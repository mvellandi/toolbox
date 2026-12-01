// The Agent journeys view: one run of agents/run.ts as the agent lived it. Its text, each shell
// command with the output it saw, the tbx calls behind the command, and the judge's findings on them.

function el(tag, props, ...children) {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children.flat().filter(child => child != null && child !== false))
  return node
}
const lines = text => text.split("\n").filter(Boolean).map(line => JSON.parse(line))
async function get(url) {
  const response = await fetch(url)
  if (!response.ok) return null
  return url.endsWith(".jsonl") ? lines(await response.text()) : response.json()
}
const resultText = content => typeof content === "string" ? content : (content ?? []).map(part => part.text ?? "").join("\n")

export async function agentRuns() {
  return (await get("/agent/index.json")) ?? []
}

export async function renderRun(container, id) {
  const [summary, calls, transcript] = await Promise.all([get(`/agent/${id}/summary.json`), get(`/agent/${id}/calls.jsonl`), get(`/agent/${id}/transcript.jsonl`)])
  if (!summary) { container.replaceChildren(el("p", { className: "notice" }, `Run ${id} has no summary.`)); return }
  const findings = summary.judge?.findings ?? []
  const callsBy = new Map((calls ?? []).map(call => [call.seq, call]))
  const findingList = seq => findings.filter(f => f.seq === seq).map(f =>
    el("li", { className: `finding ${f.severity}` }, el("span", { className: "tag" }, f.severity), ` ${f.rubric}: `, f.observation, f.suggestion ? el("div", { className: "suggestion" }, `Suggestion: ${f.suggestion}`) : null))
  const m = summary.metrics

  const head = el("div", { className: "journey-head" },
    el("p", { className: `verdict${summary.outcome.passed ? "" : " missing"}` }, el("strong", {}, summary.outcome.passed ? "Passed" : "Failed"), `: ${summary.outcome.detail}.`),
    el("dl", { className: "facts" },
      el("dt", {}, "Task"), el("dd", {}, summary.instruction),
      el("dt", {}, "Agent"), el("dd", {}, `Claude Code, ${summary.model}, ${summary.condition === "skill" ? `given tbx's agent skills (used: ${summary.metrics.skillsUsed?.join(", ") || "none"})` : "started cold"}, no settings of yours; its shell runs tbx and Claude Code's read-only commands`),
      el("dt", {}, "Cost to the agent"), el("dd", {}, `${m.tbxCalls} tbx calls (${m.failedCalls} failed), ${m.outputChars.toLocaleString()} characters of tbx output read, ${m.deniedCommands} other commands refused, ${m.turns} turns, $${(m.agentCostUsd ?? 0).toFixed(3)}, ${m.seconds} s`),
      summary.judge?.summary ? [el("dt", {}, `Judge (${summary.judge.model})`), el("dd", {}, summary.judge.summary)] : null,
      summary.judge?.error ? [el("dt", {}, "Judge"), el("dd", {}, summary.judge.error)] : null
    ))

  // The timeline: the agent's text, then each command, the output it saw, and the tbx calls that ran inside it.
  const steps = el("ol", { className: "timeline" })
  const events = (transcript ?? []).filter(row => row.event.type === "assistant" || row.event.type === "user")
  const results = new Map()
  for (const row of events) if (row.event.type === "user" && Array.isArray(row.event.message.content))
    for (const part of row.event.message.content) if (part.type === "tool_result") results.set(part.tool_use_id, { ...part, t: row.t })
  const shown = new Set()
  for (const row of events) {
    if (row.event.type !== "assistant") continue
    for (const part of row.event.message.content) {
      if (part.type === "text" && part.text.trim() && part.text.trim() !== summary.answer?.trim()) steps.append(el("li", { className: "step said" }, el("div", { className: "who" }, "Agent"), el("p", {}, part.text.trim())))
      if (part.type !== "tool_use") continue
      const result = results.get(part.id)
      const inside = (calls ?? []).filter(call => call.t >= row.t - 50 && (!result || call.t <= result.t))
        .filter(call => !shown.has(call.seq))
      for (const call of inside) shown.add(call.seq)
      steps.append(el("li", { className: `step ran${result?.is_error ? " refused" : ""}` },
        el("div", { className: "who" }, result?.is_error ? "Refused or failed" : "Ran"),
        el("code", { className: "command" }, `$ ${part.input?.command ?? JSON.stringify(part.input)}`),
        result ? el("pre", { className: "output" }, resultText(result.content).trim() || "(no output)") : null,
        inside.length ? el("ul", { className: "calls" }, ...inside.map(call =>
          el("li", {}, el("span", { className: "seq" }, `call ${call.seq}`), ` tbx ${call.argv.join(" ")} · exit ${call.exit} · ${call.ms} ms · ${(call.stdout.length + call.stderr.length).toLocaleString()} characters`,
            el("ul", { className: "findings" }, ...findingList(call.seq))))) : null))
    }
  }
  const unplaced = findings.filter(f => !callsBy.has(f.seq) || !shown.has(f.seq))
  container.replaceChildren(head,
    el("h2", {}, "Journey"), steps,
    el("h2", {}, "Final answer"), el("pre", { className: "answer" }, summary.answer ?? summary.error ?? "(none)"),
    unplaced.length ? el("div", {}, el("h2", {}, "Other findings"), el("ul", { className: "findings" }, ...unplaced.map(f => el("li", { className: `finding ${f.severity}` }, el("span", { className: "tag" }, f.severity), ` call ${f.seq} · ${f.rubric}: ${f.observation}`, f.suggestion ? el("div", { className: "suggestion" }, `Suggestion: ${f.suggestion}`) : null)))) : null)
}
