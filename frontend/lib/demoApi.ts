// Demo mode mock layer: ports the backend's cost, telemetry and guardrail
// logic to TypeScript and keeps state in memory. All data is synthetic.
import type {
  SimulationRequest,
  CostBreakdown,
  CostSummary,
  PolicyCreate,
  Policy,
  GuardrailRequest,
  GuardrailResult,
} from "./api";

const RUNS_PER_DAY = 10;
const DAYS_PER_MONTH = 30;

const MODEL_TIERS: Record<string, number> = {
  "gpt-4-turbo": 0.01,
  "gpt-4o": 0.005,
  "gpt-3.5-turbo": 0.0015,
  "claude-3-opus": 0.015,
  "claude-3-sonnet": 0.003,
};
const AGENT_NAMES = [
  "planner-agent",
  "research-agent",
  "writer-agent",
  "reviewer-agent",
  "tool-agent",
  "summarizer-agent",
  "validator-agent",
  "router-agent",
];
const WORKFLOW_TYPES = [
  "content-generation",
  "data-analysis",
  "customer-support",
  "code-review",
  "document-processing",
];

interface DemoEvent {
  workflow_id: string;
  agent_id: string;
  tokens: number;
  cost: number;
  timestamp: Date;
}

const round = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;
const delay = <T,>(v: T, ms = 250) =>
  new Promise<T>((r) => setTimeout(() => r(v), ms));

// Deterministic PRNG so the sample dashboard looks the same on every visit.
function mulberry32(a: number) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const events: DemoEvent[] = [];
const policies: Policy[] = [];
let seeded = false;
let workflowCount = 0;

function uuid(rand: () => number) {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = Math.floor(rand() * 16);
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function seed() {
  if (seeded) return false;
  const rand = mulberry32(20241);
  const randint = (a: number, b: number) => a + Math.floor(rand() * (b - a + 1));
  const workflows = WORKFLOW_TYPES.map(() => uuid(rand));
  workflowCount = workflows.length;
  const now = new Date();
  for (let dayOffset = 0; dayOffset < 14; dayOffset++) {
    const numRuns = randint(3, 12);
    for (let r = 0; r < numRuns; r++) {
      const wf = workflows[randint(0, workflows.length - 1)];
      const numAgents = randint(2, 8);
      const agents = [...AGENT_NAMES].sort(() => rand() - 0.5).slice(0, numAgents);
      const models = Object.keys(MODEL_TIERS);
      const costPer1k = MODEL_TIERS[models[randint(0, models.length - 1)]];
      const day = new Date(now);
      day.setUTCDate(day.getUTCDate() - dayOffset);
      day.setUTCHours(0, 0, 0, 0);
      for (const agent of agents) {
        const steps = randint(1, 6);
        for (let s = 0; s < steps; s++) {
          const tokensIn = randint(500, 3000);
          const tokensOut = randint(200, 2000);
          const toolCalls = randint(0, 4);
          const toolCost = round(toolCalls * (0.01 + rand() * 0.49), 4);
          const tokenCost = ((tokensIn + tokensOut) / 1000) * costPer1k;
          const ts = new Date(day.getTime() + randint(0, 23) * 3600e3 + randint(0, 59) * 60e3);
          if (ts > now) continue; // no events in the future
          events.push({
            workflow_id: wf,
            agent_id: agent,
            tokens: tokensIn + tokensOut,
            cost: round(tokenCost + toolCost, 6),
            timestamp: ts,
          });
        }
      }
    }
  }
  policies.push({
    policy_id: uuid(rand),
    customer_id: "demo-customer",
    daily_budget_limit: 50.0,
    workflow_budget_limit: 5.0,
    step_limit_per_agent: 10,
    created_at: new Date(now.getTime() - 3 * 86400e3).toISOString(),
  });
  seeded = true;
  return true;
}

export const mockApi = {
  simulateWorkflowCost(req: SimulationRequest): Promise<CostBreakdown> {
    const tokenCostPerStep = (req.tokens_per_step / 1000) * req.model_cost_per_1k_tokens;
    const toolCostPerStep = req.tool_calls_per_step * req.tool_cost_per_call;
    const costPerStep = tokenCostPerStep + toolCostPerStep;
    const costPerAgent = costPerStep * req.avg_steps_per_agent;
    const costPerWorkflow = costPerAgent * req.num_agents;
    const monthly = costPerWorkflow * RUNS_PER_DAY * DAYS_PER_MONTH;
    return delay({
      cost_per_step: round(costPerStep, 6),
      cost_per_agent: round(costPerAgent, 6),
      cost_per_workflow: round(costPerWorkflow, 6),
      monthly_projection: round(monthly, 2),
      token_cost_per_step: round(tokenCostPerStep, 6),
      tool_cost_per_step: round(toolCostPerStep, 6),
    });
  },

  getCostSummary(days: number = 7): Promise<CostSummary> {
    seed();
    const cutoff = Date.now() - days * 86400e3;
    const evs = events.filter((e) => e.timestamp.getTime() >= cutoff);
    if (!evs.length) {
      return delay({
        total_cost: 0,
        total_executions: 0,
        avg_cost_per_execution: 0,
        total_tokens: 0,
        cost_by_agent: {},
        cost_by_workflow: {},
        cost_trend: [],
        spike_detected: false,
      });
    }
    const total = evs.reduce((a, e) => a + e.cost, 0);
    const byAgent: Record<string, number> = {};
    const byWf: Record<string, number> = {};
    const daily: Record<string, number> = {};
    for (const e of evs) {
      byAgent[e.agent_id] = (byAgent[e.agent_id] || 0) + e.cost;
      byWf[e.workflow_id] = (byWf[e.workflow_id] || 0) + e.cost;
      const k = e.timestamp.toISOString().slice(0, 10);
      daily[k] = (daily[k] || 0) + e.cost;
    }
    const dailyVals = Object.values(daily);
    const avgDaily = dailyVals.reduce((a, b) => a + b, 0) / dailyVals.length;
    const roundMap = (m: Record<string, number>) =>
      Object.fromEntries(Object.entries(m).map(([k, v]) => [k, round(v, 4)]));
    return delay({
      total_cost: round(total, 4),
      total_executions: evs.length,
      avg_cost_per_execution: round(total / evs.length, 4),
      total_tokens: evs.reduce((a, e) => a + e.tokens, 0),
      cost_by_agent: roundMap(byAgent),
      cost_by_workflow: roundMap(byWf),
      cost_trend: Object.keys(daily)
        .sort()
        .map((date) => ({ date, cost: round(daily[date], 4) })),
      spike_detected: dailyVals.length > 1 && dailyVals.some((v) => v > avgDaily * 2),
    });
  },

  createPolicy(data: PolicyCreate): Promise<Policy> {
    seed();
    const p: Policy = {
      ...data,
      policy_id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now()),
      created_at: new Date().toISOString(),
    };
    policies.push(p);
    return delay(p);
  },

  getPolicies(customerId: string): Promise<Policy[]> {
    seed();
    return delay(
      policies
        .filter((p) => p.customer_id === customerId)
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
    );
  },

  evaluateGuardrail(req: GuardrailRequest): Promise<GuardrailResult> {
    seed();
    const policy = policies
      .filter((p) => p.customer_id === req.customer_id)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
    if (!policy) {
      return delay({
        status: "PASS",
        reason: "No policy configured — defaulting to PASS",
        daily_spend: 0,
        daily_budget_limit: 0,
        workflow_budget_limit: 0,
        cost_pressure: "GREEN",
        spend_velocity: 0,
      });
    }
    const todayStart = new Date();
    todayStart.setUTCHours(0, 0, 0, 0);
    const dailySpend = events
      .filter((e) => e.timestamp >= todayStart)
      .reduce((a, e) => a + e.cost, 0);
    const hoursElapsed = Math.max((Date.now() - todayStart.getTime()) / 3600e3, 1);
    const velocity = dailySpend / hoursElapsed;
    const forecast = dailySpend + velocity * (24 - hoursElapsed);

    let status = "PASS";
    let reason = "Within budget";
    if (req.execution_cost > policy.workflow_budget_limit) {
      status = "BLOCK";
      reason = `Execution cost $${req.execution_cost.toFixed(4)} exceeds workflow budget limit $${policy.workflow_budget_limit.toFixed(2)}`;
    } else if (dailySpend > policy.daily_budget_limit) {
      status = "BLOCK";
      reason = `Daily spend $${dailySpend.toFixed(4)} exceeds daily budget $${policy.daily_budget_limit.toFixed(2)}`;
    } else if (dailySpend > policy.daily_budget_limit * 0.8) {
      status = "WARN";
      reason = `Daily spend $${dailySpend.toFixed(4)} is at ${((dailySpend / policy.daily_budget_limit) * 100).toFixed(0)}% of daily budget`;
    } else if (req.step_count > policy.step_limit_per_agent) {
      status = "WARN";
      reason = `Step count ${req.step_count} exceeds agent step limit ${policy.step_limit_per_agent}`;
    }
    let pressure = "GREEN";
    if (policy.daily_budget_limit > 0) {
      const ratio = forecast / policy.daily_budget_limit;
      pressure = ratio >= 1 ? "RED" : ratio >= 0.7 ? "AMBER" : "GREEN";
    }
    return delay({
      status,
      reason,
      daily_spend: round(dailySpend, 4),
      daily_budget_limit: policy.daily_budget_limit,
      workflow_budget_limit: policy.workflow_budget_limit,
      cost_pressure: pressure,
      spend_velocity: round(velocity, 4),
    });
  },

  seedDemoData(): Promise<{ message: string; seeded: boolean }> {
    const did = seed();
    return delay(
      did
        ? {
            message: `Seeded ${workflowCount} workflows, ${events.length} events, 1 policy`,
            seeded: true,
          }
        : { message: "Demo data already exists", seeded: false },
      700
    );
  },
};
