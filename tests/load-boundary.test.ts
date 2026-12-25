import test from "node:test";
import assert from "node:assert/strict";
import { LoadBoundary } from "../server/load-boundary.ts";
import { provider } from "../server/provider.ts";
import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";

const chunk = (text:string, extra = {}): AcpStreamMessage => ({
  jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",
    update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text},...extra}},
});
const update = (frame:AcpStreamMessage) => {
  assert.ok("params" in frame);
  return (frame.params as {update:Record<string,unknown>}).update;
};
const start = () => {
  const b = new LoadBoundary();
  b.outgoing({jsonrpc:"2.0",id:0,method:"session/load",params:{sessionId:"s"}});
  return b;
};
test("load boundary scopes first anonymous live run without rewriting history or native IDs", () => {
  const b = start(), history = chunk("history");
  assert.equal(b.incoming(history).frame,history);
  assert.equal(b.incoming({jsonrpc:"2.0",id:0,result:{}}).boundary,true);
  const a = update(b.incoming(chunk("A")).frame), z = update(b.incoming(chunk("B")).frame);
  assert.equal(a.messageId,z.messageId);
  assert.ok(a.messageId);
  assert.deepEqual(a.content,{type:"text",text:"A"});
  const native = chunk("C",{messageId:"native"});
  assert.equal(b.incoming(native).frame,native);
  const later = chunk("D");
  assert.equal(b.incoming(later).frame,later);
});
test("prompt and reload retire only their session's synthetic live run", () => {
  for (const method of ["session/prompt", "session/load"]) {
    for (const autonomous of [false, true]) {
      const b = start();
      b.incoming({jsonrpc:"2.0",id:0,result:{}});
      if (autonomous) b.incoming(chunk("autonomous"));
      b.outgoing({jsonrpc:"2.0",id:1,method,params:{sessionId:"other"}});
      assert.ok(update(b.incoming(chunk("still s")).frame).messageId);
      b.outgoing({jsonrpc:"2.0",id:2,method,params:{sessionId:"s"}});
      const reply = chunk("next");
      assert.equal(b.incoming(reply).frame,reply);
      b.outgoing({jsonrpc:"2.0",id:3,method:"session/prompt",params:{sessionId:"s"}});
      assert.equal(b.incoming(reply).frame,reply);
    }
  }
});
test("empty message IDs are anonymous just like the pinned SDK", () => {
  const b = start();
  b.incoming({jsonrpc:"2.0",id:0,result:{}});
  const first = update(b.incoming(chunk("A",{messageId:""})).frame);
  const second = update(b.incoming(chunk("B")).frame);
  assert.ok(first.messageId);
  assert.equal(first.messageId,second.messageId);
});

test("load errors do not create boundaries; tool/user/plan and thought transitions end the first run", () => {
  const b = start();
  assert.equal(b.incoming({jsonrpc:"2.0",id:0,error:{code:-32002,message:"missing"}}).boundary,false);
  const untouched = chunk("x");
  assert.equal(b.incoming(untouched).frame,untouched);
  for (const sessionUpdate of ["tool_call","user_message_chunk","plan","agent_thought_chunk"]) {
    const x = start();
    x.incoming({jsonrpc:"2.0",id:0,result:{}});
    x.incoming(chunk("first"));
    x.incoming(chunk("transition",{sessionUpdate}));
    assert.equal(x.incoming(untouched).frame,untouched);
  }
});

test("coalesces contiguous native reply steps across hidden background wakeups and tool_call_update", () => {
  const b = new LoadBoundary();
  b.outgoing({jsonrpc:"2.0",id:1,method:"session/prompt",params:{sessionId:"s"}});
  const first = chunk("\n\nMain report", {messageId:"step-37"});
  assert.equal(b.incoming(first).frame, first);
  const firstTail = chunk(" complete.", {messageId:"step-37"});
  assert.equal(b.incoming(firstTail).frame, firstTail);
  // In-place background tool completion does not split a contiguous reply.
  b.incoming({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",
    update:{sessionUpdate:"tool_call_update",toolCallId:"bg-1",status:"completed"}}});
  const follow = update(b.incoming(chunk("\n\nAddendum", {messageId:"step-39"})).frame);
  assert.equal(follow.messageId, "step-37");
  assert.deepEqual(follow.content, {type:"text", text:"\n\nAddendum"});
  const followTail = update(b.incoming(chunk(" done.", {messageId:"step-39"})).frame);
  assert.equal(followTail.messageId, "step-37");
  assert.deepEqual(followTail.content, {type:"text", text:" done."});

  // Missing leading newline on a new contiguous step inserts a paragraph break once.
  const emptyStart = update(b.incoming(chunk("", {messageId:"step-41"})).frame);
  assert.equal(emptyStart.messageId, "step-37");
  assert.deepEqual(emptyStart.content, {type:"text", text:""});
  const noNl = update(b.incoming(chunk("Extra note", {messageId:"step-41"})).frame);
  assert.equal(noNl.messageId, "step-37");
  assert.deepEqual(noNl.content, {type:"text", text:"\n\nExtra note"});
  const noNlTail = update(b.incoming(chunk("!", {messageId:"step-41"})).frame);
  assert.equal(noNlTail.messageId, "step-37");
  assert.deepEqual(noNlTail.content, {type:"text", text:"!"});
});

test("reply coalescing stops at thought, tool_call, user, plan, compaction, permission, prompt end, reload and close", () => {
  const breakers: Array<(b: LoadBoundary) => void> = [
    b => { b.incoming(chunk("t", {sessionUpdate:"agent_thought_chunk"})); },
    b => { b.incoming(chunk("", {sessionUpdate:"user_message_chunk"})); },
    b => { b.incoming({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"tool_call",toolCallId:"c1"}}}); },
    b => { b.incoming({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"plan",entries:[]}}}); },
    b => { b.incoming({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"compaction_update",status:"completed"}}}); },
    b => { b.incoming({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"compaction_summary_chunk",content:{type:"text",text:"sum"}}}}); },
    b => { b.incoming(chunk("anon")); },
    b => { b.incoming({jsonrpc:"2.0",id:"p1",method:"session/request_permission",params:{sessionId:"s"}}); },
    b => { b.incoming({jsonrpc:"2.0",id:"e1",method:"elicitation/create",params:{sessionId:"s"}}); },
    b => { b.incoming({jsonrpc:"2.0",id:1,result:{stopReason:"end_turn"}}); },
    b => { b.outgoing({jsonrpc:"2.0",id:2,method:"session/prompt",params:{sessionId:"s"}}); },
    b => { b.outgoing({jsonrpc:"2.0",id:2,method:"session/load",params:{sessionId:"s"}}); },
    b => { b.outgoing({jsonrpc:"2.0",id:2,method:"session/close",params:{sessionId:"s"}}); },
  ];
  for (const breakRun of breakers) {
    const b = new LoadBoundary();
    b.outgoing({jsonrpc:"2.0",id:1,method:"session/prompt",params:{sessionId:"s"}});
    b.incoming(chunk("First", {messageId:"step-1"}));
    breakRun(b);
    const next = chunk("Second", {messageId:"step-3"});
    assert.equal(b.incoming(next).frame, next);
  }
  // Answering an earlier concurrent permission also breaks the active reply run.
  const b = new LoadBoundary();
  b.incoming({jsonrpc:"2.0",id:"perm-a",method:"session/request_permission",params:{sessionId:"s"}});
  b.incoming({jsonrpc:"2.0",id:"perm-b",method:"session/request_permission",params:{sessionId:"s"}});
  b.outgoing({jsonrpc:"2.0",id:"perm-b",result:{outcome:{outcome:"cancelled"}}});
  b.incoming(chunk("reply-b", {messageId:"perm-b"}));
  b.outgoing({jsonrpc:"2.0",id:"perm-a",result:{outcome:{outcome:"selected",optionId:"yes"}}});
  const replyA = chunk("reply-a", {messageId:"perm-a"});
  assert.equal(b.incoming(replyA).frame, replyA);
});

test("retired reply IDs never merge into newer replies, coalesced IDs stay stable, and replay stops at load boundary", () => {
  const b = start();
  b.incoming(chunk("History 1", {messageId:"step-1"}));
  assert.equal(update(b.incoming(chunk("\n\nHistory 2", {messageId:"step-3"})).frame).messageId, "step-1");
  assert.equal(b.incoming({jsonrpc:"2.0",id:0,result:{}}).boundary, true);
  // First live reply after load must not merge into replayed history.
  const live = chunk("Live 1", {messageId:"step-5"});
  assert.equal(b.incoming(live).frame, live);
  // Late chunk for retired history step-3 still maps to step-1, never live step-5.
  assert.equal(update(b.incoming(chunk(" late", {messageId:"step-3"})).frame).messageId, "step-1");
  // Non-text message chunks pass through unchanged.
  const image: AcpStreamMessage = {jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",
    update:{sessionUpdate:"agent_message_chunk",messageId:"step-7",content:{type:"image",data:"AA==",mimeType:"image/png"}}}};
  assert.equal(b.incoming(image).frame, image);
  // Bounded reply ID tracking evicts oldest entries cleanly without failing.
  for (let i = 0; i < 520; i++) {
    b.incoming({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"tool_call",toolCallId:`t-${i}`}}});
    b.incoming(chunk("x", {messageId:`step-evict-${i}`}));
  }
  b.outgoing({jsonrpc:"2.0",id:99,method:"session/close",params:{sessionId:"s"}});
  b.clear();
});

test("real SDK combines contiguous step-N and step-N+2 chunks into one assistant_message in live and replay", {timeout:6000}, async () => {
  const cli = String.raw`
const rl=require('node:readline');
const send=m=>console.log(JSON.stringify({jsonrpc:'2.0',...m}));
const upd=update=>send({method:'session/update',params:{sessionId:'native',update}});
const emitPair=()=>{
  upd({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'Checking updates'}});
  upd({sessionUpdate:'agent_message_chunk',messageId:'step-37',content:{type:'text',text:'\n\n### 1. Main report'}});
  upd({sessionUpdate:'agent_message_chunk',messageId:'step-37',content:{type:'text',text:'\nAll details.'}});
  upd({sessionUpdate:'agent_message_chunk',messageId:'step-39',content:{type:'text',text:'\n\nAddendum done.'}});
};
rl.createInterface({input:process.stdin}).on('line',l=>{
  const m=JSON.parse(l), r=result=>send({id:m.id,result});
  if(m.method==='initialize') return r({protocolVersion:1,agentCapabilities:{loadSession:true}});
  if(m.method==='session/new') return r({sessionId:'native',configOptions:[]});
  if(m.method==='session/load'){
    upd({sessionUpdate:'user_message_chunk',content:{type:'text',text:'hi'}});
    emitPair();
    return r({});
  }
  if(m.method==='session/close') return r({});
  if(m.method==='session/prompt'){ emitPair(); return r({stopReason:'end_turn'}); }
});`;
  const c = await provider({checkVersion:async () => "1.6.1"}).connect({
    versions:[1],
    capabilities:["prompt.message","session.persistence"],
    launch:{command:process.execPath,args:["-e",cli],env:{PATH:process.env.PATH!}},
  });
  const rows: ProviderEvent[] = [];
  const waiters = new Set<() => void>();
  c.onEvent(e => { rows.push(e); for (const w of [...waiters]) w(); });
  const wait = (pred: (e: ProviderEvent) => boolean, from = 0) => new Promise<ProviderEvent>((res, rej) => {
    const check = () => {
      const hit = rows.slice(from).find(pred);
      if (hit) { clearTimeout(t); waiters.delete(check); res(hit); }
    };
    const t = setTimeout(() => { waiters.delete(check); rej(new Error("timeout")); }, 4000);
    waiters.add(check); check();
  });
  try {
    const config = {cwd:process.cwd(),env:{},persist:true,settings:{},mcpServers:{}};
    await c.send({type:"session.open",sessionId:"s",requestId:"o1",history:"skip",config});
    await wait(e => e.type === "session.ready");
    const opened = rows.find(e => e.type === "session.opened");
    assert.ok(opened?.type === "session.opened");
    const fromPrompt = rows.length;
    await c.send({type:"session.prompt",sessionId:"s",prompt:{clientMessageId:"m1",delivery:"auto",input:{type:"message",content:[{type:"text",text:"hi"}]}}});
    await wait(e => e.type === "session.turn" && e.state === "completed", fromPrompt);
    const liveReplies = rows.slice(fromPrompt).flatMap(e =>
      e.type === "timeline.item" && e.item.type === "assistant_message" ? [e.item] : []);
    assert.deepEqual([...new Set(liveReplies.map(item => item.id))], [JSON.stringify(["agent_message_chunk","step-37"])]);
    assert.equal(liveReplies.at(-1)!.messageId, "step-37");
    assert.equal(liveReplies.at(-1)!.text, "\n\n### 1. Main report\nAll details.\n\nAddendum done.");

    await c.send({type:"session.close",sessionId:"s",requestId:"c1"});
    await wait(e => e.type === "session.closed");
    const fromReplay = rows.length;
    await c.send({type:"session.open",sessionId:"s",requestId:"o2",history:"replay",persistence:opened.persistence,config});
    await wait(e => e.type === "session.ready", fromReplay);
    const replayReplies = rows.slice(fromReplay).flatMap(e =>
      e.type === "timeline.item" && e.item.type === "assistant_message" ? [e.item] : []);
    assert.deepEqual([...new Set(replayReplies.map(item => item.id))], [JSON.stringify(["agent_message_chunk","step-37"])]);
    assert.equal(replayReplies.at(-1)!.text, "\n\n### 1. Main report\nAll details.\n\nAddendum done.");
  } finally { await c.close(); }
});
