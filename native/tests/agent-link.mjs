// Use the native relay as an MCP client would, on a fresh Debug-only profile.
// No real agent configuration, fixed ports or real BOOTH session are involved.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { basename, join } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";

export async function agentLink(call, root, dest, fixture) {
  await call("trialStart", {mode:"empty"});
  await call("json", {json:fixture});
  const file = join(dest,"mcp-token");
  const inactive = await call("mcpStatus");
  assert.equal(inactive.enabled,false);
  assert.equal(inactive.argument,"--mcp");
  assert.equal(inactive.canConfigure,true);
  const permissions = inactive.permissions;
  assert.equal(permissions.download,"off");
  assert.equal(permissions.allowUnityImport,false);
  const enable = {enabled:true,permissions,confirmed:true};
  await assert.rejects(readFile(file), {code:"ENOENT"});
  await assert.rejects(call("mcpSettings", {...enable,confirmed:false}));
  await assert.rejects(call("agentClients"));
  await assert.rejects(call("mcpSettings", {...enable,permissions:{...permissions,download:"ask"}}));
  const active = await call("mcpSettings",enable);
  assert.equal(active.enabled,true);
  assert.notEqual(active.port,17321);
  assert.equal((await call("status")).listening,false);
  assert.equal((await call("editorStatus")).enabled,false);
  const secret = (await readFile(file,"utf8")).trim();
  assert.ok(secret.length > 0 && !JSON.stringify(active).includes(secret));
  const endpoint = "http://127.0.0.1:" + active.port;
  const post = async (path,headers={}) => {
    const response = await fetch(endpoint + path,{method:"POST",headers,body:"{}",redirect:"error",signal:AbortSignal.timeout(4000)});
    await response.text();
    return response.status;
  };
  assert.equal(await post("/extension/hello"),403);
  assert.equal(await post("/unity/hello"),403);
  assert.equal(await post("/mcp/hello", {Origin:"https://example.org"}),403);
  assert.equal(await post("/mcp/capabilities",{Origin:"https://example.org",Authorization:"Bearer "+secret}),403);
  const relay = spawn(process.argv[2],["--mcp"],{windowsHide:true,stdio:["pipe","pipe","ignore"],
    env:{...process.env,LIBMANOR_UNO_TEST_NAME:basename(root),LIBMANOR_UNO_TEST_PORT:String(active.port)}});
  const exited = once(relay,"exit");
  const lines = createInterface({input:relay.stdout})[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method,params={}) {
    relay.stdin.write(JSON.stringify({jsonrpc:"2.0",method,id:++id,params})+"\n");
    const line = await lines.next();
    assert.ok(!line.done, "MCP relay stopped unexpectedly");
    const msg = JSON.parse(line.value);
    assert.equal(msg.id,id);
    return msg;
  }
  const tools = async () => (await rpc("tools/list")).result.tools.map(t => t.name);
  const timer = setTimeout(()=>relay.kill(),20000);
  try {
    assert.ok((await rpc("initialize",{protocolVersion:"2025-03-26"})).result.serverInfo);
    const initial = await tools();
    assert.ok(initial.includes("search_library") && initial.includes("product_files") && initial.includes("unity_project"));
    assert.ok(!initial.includes("download_file") && !initial.includes("import_to_unity"));
    const query = {name:"search_library",arguments:{query:"ワンピース"}};
    const reply = await rpc("tools/call",query);
    assert.ok(reply.result && JSON.stringify(reply.result).includes("7331411"));
    await call("mcpSettings",{...enable, permissions:{...permissions,allowLibrary:false,allowFiles:false}});
    assert.deepEqual(await tools(),["unity_project"]);
    assert.ok((await rpc("tools/call",query)).error);
    await assert.rejects(call("mcpRenew"));
    await call("mcpRenew",{confirmed:true});
    assert.ok((await readFile(file,"utf8")).trim() !== secret);
    assert.equal(await post("/mcp/capabilities",{Authorization:"Bearer "+secret}),401);
    assert.deepEqual(await tools(),["unity_project"]);

    const folder = join(dest,"test-home",".cursor");
    await mkdir(folder,{recursive:true});
    const config = join(folder,"mcp.json");
    await writeFile(config,JSON.stringify({mcpServers:{example:{command:"placeholder"}}}));
    const cursor = async () => (await call("agentClients")).find(c=>c.id==="cursor");
    assert.equal((await cursor()).config,"none");
    const change = {id:"cursor",add:true,expected:"none",confirmed:true};
    await assert.rejects(call("agentConfig",{...change,confirmed:false}));
    await assert.rejects(call("agentConfig",{...change,id:"claude-code"}));
    await call("agentConfig",change);
    assert.equal((await cursor()).config,"current");
    const servers = JSON.parse(await readFile(config,"utf8")).mcpServers;
    assert.equal(servers.example.command,"placeholder");
    assert.deepEqual(servers.vrclibman.args,["--mcp"]);
    assert.equal(servers.vrclibman.command,active.command);
    await assert.rejects(call("agentConfig",change));
    await call("agentSkill",change);
    assert.equal((await cursor()).skill,"current");
    const remove = {...change,add:false,expected:"current"};
    await call("agentSkill",remove);
    await call("agentConfig",remove);
    await writeFile(config,JSON.stringify({mcpServers:{vrclibman:{command:"old.exe",args:["--mcp"]}}}));
    await assert.rejects(call("agentConfig",{...remove,expected:"otherPath"}));
    await assert.rejects(call("agentConfig",{...change,expected:"otherPath"}));
    assert.equal((await cursor()).config,"otherPath");
    assert.equal((await cursor()).skill,"none");

    await call("enableExtension",{confirmed:true});
    const combined = await call("status");
    assert.ok(combined.listening && combined.mcpListening && !combined.unityListening);
    assert.equal(combined.port,active.port);
    await call("mcpSettings",{...enable,permissions:{...permissions,download:"ask"}});
    assert.ok((await tools()).includes("download_file"));
    await assert.rejects(call("disableExtension"), /確認/);
    const stopped = await call("disableExtension",{confirmed:true});
    assert.ok(!stopped.listening && stopped.mcpListening);
    await assert.rejects(call("connect"), /試用版/);
    await assert.rejects(call("pairingCode"), /試用版|受信/);
    assert.equal(await post("/extension/hello"),403);
    assert.ok(!(await tools()).includes("download_file"));
    assert.ok((await tools()).includes("search_library"));
    await call("enableExtension",{confirmed:true});
    assert.ok((await tools()).includes("download_file"));
    await call("mcpSettings",{enabled:false,confirmed:true});
    assert.equal((await call("status")).listening,true);
    assert.equal(await post("/mcp/hello"),403);
    await assert.rejects(readFile(file), {code:"ENOENT"});
    assert.deepEqual(await tools(),[]);
    await call("mcpSettings",enable);
    assert.ok((await tools()).includes("search_library"));
  } finally {
    relay.stdin.end();
    await exited;
    clearTimeout(timer);
  }
}
