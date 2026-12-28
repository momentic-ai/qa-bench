import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, TestContext } from "node:test";

import { selectComparisonFixtures } from "../../evals/fixture-selection";
import { runAgent } from "../../evals/run-agent";
import { selectFullAppAgent } from "../../tasks/full-app/agent";
import { parseFullAppOptions } from "../../tasks/full-app/options";

async function runWithCli(
  t: TestContext,
  outcome:
    | "report"
    | "no-browser"
    | "redirect"
    | "denied"
    | "e2e-model-only"
    | "delegate"
    | "child-missing",
  signal = AbortSignal.timeout(10_000),
) {
  const directory = await mkdtemp(path.join(tmpdir(), "qa-bench-test-"));
  const scratch = "/tmp/" + path.basename(directory) + ".log";
  if (outcome === "e2e-model-only" && process.platform === "linux") {
    await writeFile(scratch, "host", { flag: "wx" });
    t.after(() => rm(scratch, { force: true }));
  }
  const previousPath = process.env.PATH;
  const previousKey = process.env.GEMINI_API_KEY;
  t.after(async () => {
    process.env.PATH = previousPath;
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousKey;
    await rm(directory, { recursive: true, force: true });
  });
  const bin = path.join(directory, "run");
  await mkdir(bin);
  process.env.PATH = bin + path.delimiter + previousPath;
  process.env.GEMINI_API_KEY = "test-only";
  // Exercise the process boundary without an installed CLI, provider or browser.
  await writeFile(
    path.join(bin, "agy"),
    `#!/usr/bin/env node
const { readFileSync, mkdirSync, writeFileSync } = require("node:fs");
const config = JSON.parse(readFileSync(process.env.HOME + "/.gemini/config/mcp_config.json"));
const artifacts = process.env.HOME + "/.gemini/antigravity-cli/brain/session";
mkdirSync(artifacts + "/.system_generated/steps/2", {recursive:true});
writeFileSync(artifacts + "/.system_generated/steps/2/output.txt", "full tool output");
writeFileSync(artifacts + "/labels.png", "screenshot");
writeFileSync(artifacts + "/private.log", "private");
const outcome = ${JSON.stringify(outcome)};
const emit = (event) => console.log(JSON.stringify(event));
const usage = { input_tokens: 1000, cache_read_tokens: 2000, output_tokens: 100, thinking_tokens: 60 };
emit({event: "init", conversation_id: "session", init: { model: process.argv[process.argv.indexOf("--model")+1] }});
emit({event: "step_update", step_update: {state: "DONE", step_type: "agent_response", usage}});
if (outcome === "delegate" || outcome === "child-missing") {
  const subagent_info = {subagents: [{conversation_id: "worker"}]};
  for (const state of ["ACTIVE", "DONE"])
    emit({event:"step_update", step_update:{state, tool_name:"invoke_subagent", subagent_info}});
  if (outcome === "delegate") {
    const logs = artifacts + "/../worker/.system_generated/logs";
    mkdirSync(logs, {recursive: true});
    writeFileSync(logs + "/transcript.jsonl", [
      {type:"PLANNER_RESPONSE",status:"DONE",model:"gemini-4-neon-medium",...usage,
       content:"private planner text",tool_calls:[{name:"run_command",args:{CommandLine:JSON.stringify("agent-browser open https://fixture.test/labels")}}]},
      {type:"GENERIC",status:"DONE",exit_code:0,content:"Command exited with code 0.\\nCommand output:\\nhttps://fixture.test/labels"},
      {type:"PLANNER_RESPONSE",status:"DONE",model:"gemini-4-neon-medium",...usage,
       tool_calls:[{name:"send_message",args:{Message:'"long message... [truncated]'}}]},
      {type:"GENERIC",status:"DONE",content:"Sent."},
      {type:"PLANNER_RESPONSE",status:"DONE",model:"gemini-4-neon-medium",...usage},
    ].map(line => JSON.stringify(line)).join("\\n"));
  }
}
if (outcome === "e2e-model-only") {
  const { journal } = JSON.parse(process.env.QA_BENCH_E2E);
  if (process.platform === "linux") {
    const scratch = ${JSON.stringify(scratch)};
    require("node:child_process").execFileSync("sh", ["-c", 'echo trial > "$1"', "sh", scratch]);
    writeFileSync(journal + ".observed", readFileSync(scratch));
  }
  writeFileSync(journal, JSON.stringify({
    provider: "google", model: "gemini-4-neon",
    usage: { inputTokens: { total: 10 }, outputTokens: { total: 2 } }
  }));
} else if (outcome !== "no-browser" && outcome !== "delegate") emit({event: "step_update", step_update: {
  state: "DONE", tool_name: "call_mcp_tool", tool_info: {
    parameters: { ServerName: "playwright", ToolName: "browser_navigate", Arguments: {url: "https://fixture.test/labels"} },
    output: "### Ran Playwright code\\nawait page.goto('https://fixture.test/labels');\\n### Page\\n- Page URL: " +
      (outcome === "redirect" ? "https://fixture.test.example.org/" : "https://fixture.test/labels")
  }
}});
const { serverUrl, headers } = config.mcpServers.reporting;
const parameters = {id: "1", bug: {name: "Label", expected: "Shown", actual: "x".repeat(543), summary: "Missing", reproSteps: ["Open labels"]}};
fetch(serverUrl, {
  method: "POST", headers: {...headers, "content-type":"application/json"},
  body: JSON.stringify({jsonrpc:"2.0", id: 1, method: "tools/call", params: {
    name: "submit_bug", arguments: parameters, _meta: {"antigravity.google/conversation_id":"session"}
  }})
}).then(response => response.json()).then(({result}) => {
  if (!result || result.isError) throw new Error("Reporting failed");
  parameters.bug.actual = "x".repeat(512) + "…";
  emit({event:"step_update",step_update:{state:"DONE",conversation_id:"session",tool_name:"mcp_reporting_submit_bug",tool_info:{parameters,output:result.content[0].text}}});
  emit({event: "result", result: {status: "SUCCESS", usage,
    denied_actions: outcome === "denied" ? [{action: "execute_url", display_name: "navigate"}] : undefined
  }});
});
`,
    { mode: 0o700 },
  );
  const [fixture] = await selectComparisonFixtures("gitea/areas/labels");
  const reportDirectory = path.join(directory, "report");
  const input = [
    "--agent",
    outcome === "e2e-model-only"
      ? "antigravity-e2e"
      : outcome === "delegate"
        ? "antigravity-agent-browser"
        : "antigravity-playwright-mcp",
    "--browser",
    "local",
    "--prevent-cheating",
  ];
  const selection = selectFullAppAgent(parseFullAppOptions(input), {});
  const definition = await selection.create();
  const agent = await definition.create(
    {
      fixture,
      targetUrl: new URL("https://fixture.test"),
      reportDirectory,
      runDirectory: path.join(directory, "run"),
    },
    signal,
  );
  const run = await runAgent({
    agent,
    signal,
    message: "Test labels",
    timeLimitMs: 5000,
  });
  return {
    run,
    scratch,
    selection,
    reportDirectory,
    runDirectory: path.join(directory, "run"),
  };
}

test(
  "e2e shell children share the agent's private /tmp and leave host files untouched",
  { skip: process.platform !== "linux" },
  async (t) => {
    const { runDirectory, scratch } = await runWithCli(t, "e2e-model-only");
    assert.equal(
      await readFile(
        path.join(runDirectory, "e2e-model-calls.jsonl.observed"),
        "utf8",
      ),
      "trial\n",
    );
    assert.equal(await readFile(scratch, "utf8"), "host");
  },
);
