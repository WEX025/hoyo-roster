import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);
const games = ["genshin", "zzz", "hsr"];
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const python = join(root, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");

test("a fresh process rechecks identity, reuses a committed game and automatically reports", {timeout:120000}, async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "hoyo-workflow-restart-")));
  const directory = join(temp, "run");
  const fixture = join(root, "tests/fixtures_collection_process.mjs");
  try {
    await execute(process.execPath, [fixture, directory, python, "interrupt"], { timeout:60000 });
    const partial = JSON.parse(await readFile(join(directory,"workflow.json"),"utf8"));
    assert.deepEqual(Object.keys(partial.completed),["genshin"]);
    const result = await execute(process.execPath,[fixture,directory,python,"resume"],{timeout:60000});
    const output = JSON.parse(result.stdout);
    assert.equal(output.state,"SUCCEEDED");
    assert.equal(output.reads.filter(([g,s])=>g==="genshin"&&s==="page:identity").length,1);
    assert.equal(output.reads.filter(([g,s])=>g==="genshin"&&s==="page:roster").length,0);
    for (const game of ["zzz", "hsr"]) {
      assert.equal(output.reads.filter(([g,s])=>g===game&&s==="page:roster").length,2);
    }
    const final = JSON.parse(await readFile(join(directory,"workflow.json"),"utf8"));
    assert.equal(final.attempts.length,2);
    assert.equal(final.attempts[0].outcome,"INTERRUPTED");
    assert.equal(final.completed.genshin.sha256,partial.completed.genshin.sha256);
    const report = JSON.parse(await readFile(join(directory,"report/summary.json"),"utf8"));
    assert.equal(report.games.length,games.length);
    assert.equal(report.metrics_complete,false);
    assert.equal(JSON.stringify(report).includes("123456789"),false);
  } finally { await rm(temp,{recursive:true,force:true}); }
});

test("default workflow uses one-second cross-game starts and commits three double passes", {timeout:120000}, async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "hoyo-workflow-parallel-")));
  try {
    const directory = join(temp, "run");
    const result = await execute(process.execPath, [join(root, "tests/fixtures_collection_process.mjs"), directory, python, "parallel"], {timeout:110000, windowsHide:true});
    const output = JSON.parse(result.stdout);
    assert.equal(output.state,"SUCCEEDED");
    for (const game of games) {
      assert.equal(output.reads.filter(([g,s])=>g===game&&s==="page:roster").length,2);
      const spans = output.spans.filter(s=>s.game===game);
      for (let n=1;n<spans.length;n++) assert.ok(spans[n].start >= spans[n-1].end);
    }
    const spans = output.spans;
    const calls = JSON.parse(await readFile(join(directory,"attempts","0001","result.json"),"utf8")).events
      .filter(e=>e.startsWith("CLIENT_TIMING=")).map(e=>JSON.parse(e.slice(14)))
      .filter(e=>e.method==="source.read").sort((a,b)=>a.started-b.started);
    const gaps = calls.slice(1).map((c,i)=>c.started-calls[i].started);
    assert.ok(Math.min(...gaps)>=999 && Math.min(...gaps)<1900);
    for (const game of games) {
      const lane=calls.filter(c=>c.game===game);
      assert.ok(lane.slice(1).every((c,i)=>c.started-lane[i].started>=1999));
    }
    assert.ok(spans.some((a,n)=>spans.slice(n+1).some(b=>a.game!==b.game&&b.start<a.end)), "different games must actually overlap");
    const state = JSON.parse(await readFile(join(directory,"workflow.json"),"utf8"));
    assert.equal(state.config.parallel_games,true);
    assert.equal(state.config.cross_game_interval_ms,1000);
    assert.ok(state.version.source_sha);
    assert.equal(state.version.installation_matches_source,true);
  } finally { await rm(temp,{recursive:true,force:true}); }
});
