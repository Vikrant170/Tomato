import { config } from '../../config.js';
import type { AuthUser } from '../../plugins/auth.js';
import { getOrderForActor } from '../orders/service.js';
import {
  classifyDelayReason,
  getDispatchStatusTool,
  getOrderDetailsTool,
  getOrderTimelineTool,
  getRiderEtaTool,
  type DelayReason,
  type DispatchStatusToolResult,
  type OrderDetailsToolResult,
  type OrderTimelineEvent,
  type RiderEtaToolResult,
} from './tools.js';

export interface SupportAskResponse {
  order_id: string;
  status: string;
  delay_reason: DelayReason;
  answer: string;
  tools_called: string[];
  grounded_data: {
    order: OrderDetailsToolResult;
    dispatch: DispatchStatusToolResult;
    eta: RiderEtaToolResult | null;
    timeline: OrderTimelineEvent[];
  };
}

const SYSTEM_PROMPT = `You are Tomato Live's order support assistant.
You MUST ONLY answer using facts returned by your tool calls.
NEVER invent or guess an order status, rider assignment, or ETA.
Always call the relevant tools for the given order_id before answering "where is my order?" or "why is it late?".
Keep your response concise and factual.`;

const TOOL_DECLARATIONS = [
  {
    name: 'get_order_details',
    description: 'Fetch current order status, timestamps, total, and assigned rider_id from Postgres.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
    },
  },
  {
    name: 'get_dispatch_status',
    description: 'Fetch dispatch offer counts (pending, expired, accepted) for the order.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
    },
  },
  {
    name: 'get_rider_eta',
    description: 'Fetch the assigned rider live GPS location and estimated ETA in seconds.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
    },
  },
  {
    name: 'get_order_timeline',
    description: 'Fetch chronological order_events audit log for the order.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
    },
  },
] as const;

async function executeTool(
  name: string,
  orderId: string,
  toolsCalled: string[]
): Promise<unknown> {
  toolsCalled.push(name);
  switch (name) {
    case 'get_order_details':
      return getOrderDetailsTool(orderId);
    case 'get_dispatch_status':
      return getDispatchStatusTool(orderId);
    case 'get_rider_eta':
      return getRiderEtaTool(orderId);
    case 'get_order_timeline':
      return getOrderTimelineTool(orderId);
    default:
      return { error: `Unknown tool: ${name}` };
  }
}

async function runGeminiToolLoop(params: {
  apiKey: string;
  orderId: string;
  question: string;
  toolsCalled: string[];
}): Promise<string | null> {
  const { apiKey, orderId, question, toolsCalled } = params;
  const model = process.env.GEMINI_MODEL || config.geminiModel;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

  const contents: Array<Record<string, unknown>> = [
    {
      role: 'user',
      parts: [{ text: `Order ID: ${orderId}\nCustomer question: ${question}` }],
    },
  ];

  for (let round = 0; round < 4; round++) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents,
        tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
      }),
    });

    if (!res.ok) return null;
    const data = (await res.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            text?: string;
            functionCall?: { name: string; args?: { order_id?: string } };
          }>;
        };
      }>;
    };

    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const fnCalls = parts.filter((p) => p.functionCall);

    if (fnCalls.length === 0) {
      const text = parts.map((p) => p.text ?? '').join('').trim();
      return text || null;
    }

    contents.push({ role: 'model', parts });

    const responseParts = [];
    for (const part of fnCalls) {
      const call = part.functionCall!;
      const targetOrderId = call.args?.order_id ?? orderId;
      const result = await executeTool(call.name, targetOrderId, toolsCalled);
      responseParts.push({
        functionResponse: {
          name: call.name,
          response: { result },
        },
      });
    }
    contents.push({ role: 'user', parts: responseParts });
  }

  return null;
}

async function runOpenAiToolLoop(params: {
  apiKey: string;
  orderId: string;
  question: string;
  toolsCalled: string[];
}): Promise<string | null> {
  const { apiKey, orderId, question, toolsCalled } = params;
  const baseUrl = (process.env.OPENAI_BASE_URL || config.openaiBaseUrl).replace(/\/$/, '');
  const model = process.env.OPENAI_MODEL || config.openaiModel;

  const messages: Array<Record<string, unknown>> = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: `Order ID: ${orderId}\nCustomer question: ${question}` },
  ];

  const tools = TOOL_DECLARATIONS.map((t) => ({
    type: 'function',
    function: t,
  }));

  for (let round = 0; round < 4; round++) {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ model, messages, tools }),
    });

    if (!res.ok) return null;
    const data = (await res.json()) as {
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
    };

    const msg = data.choices?.[0]?.message;
    if (!msg) return null;

    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      return msg.content?.trim() || null;
    }

    messages.push(msg);

    for (const tc of msg.tool_calls) {
      let args: { order_id?: string } = {};
      try {
        args = JSON.parse(tc.function.arguments || '{}');
      } catch {
        args = {};
      }
      const result = await executeTool(
        tc.function.name,
        args.order_id ?? orderId,
        toolsCalled
      );
      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: JSON.stringify(result),
      });
    }
  }

  return null;
}

function buildGroundedAnswer(params: {
  order: OrderDetailsToolResult;
  dispatch: DispatchStatusToolResult;
  eta: RiderEtaToolResult | null;
  delayReason: DelayReason;
}): string {
  const { order, dispatch, eta, delayReason } = params;
  const etaMins = eta ? Math.max(1, Math.round(eta.eta_seconds / 60)) : null;

  switch (order.status) {
    case 'PLACED':
      return `Your order (${order.id}) is currently PLACED and waiting for payment confirmation.`;
    case 'ACCEPTED':
      return delayReason === 'PREP_DELAY'
        ? `Your order (${order.id}) is ACCEPTED and currently delayed in restaurant preparation.`
        : `Your order (${order.id}) is ACCEPTED and being prepared by the restaurant.${etaMins ? ` Estimated delivery in ~${etaMins} min.` : ''}`;
    case 'READY':
      if (order.rider_id) {
        return `Your order (${order.id}) is READY and assigned to rider ${order.rider_id} for pickup.${etaMins ? ` Estimated arrival in ~${etaMins} min.` : ''}`;
      }
      if (delayReason === 'OFFER_TIMEOUT_RETRY') {
        return `Your order (${order.id}) is READY. ${dispatch.expired_offers} rider offer(s) timed out and dispatch is retrying with the next nearest rider.`;
      }
      return `Your order (${order.id}) is READY and waiting for an available nearby rider.`;
    case 'PICKED_UP':
      return `Your order (${order.id}) has been PICKED_UP by rider ${order.rider_id}.${etaMins ? ` Estimated arrival in ~${etaMins} min.` : ''}`;
    case 'DELIVERED':
      return `Your order (${order.id}) has been DELIVERED.`;
    case 'CANCELLED':
      return `Your order (${order.id}) was CANCELLED.`;
    default:
      return `Your order (${order.id}) is currently in status ${order.status}.`;
  }
}

export async function askSupport(params: {
  orderId: string;
  question: string;
  actor: AuthUser;
}): Promise<SupportAskResponse> {
  const { orderId, question, actor } = params;

  // Enforce order ownership/RBAC before exposing order data
  await getOrderForActor(orderId, actor);

  const toolsCalled: string[] = [];
  const geminiKey = process.env.GEMINI_API_KEY || config.geminiApiKey;
  const openaiKey = process.env.OPENAI_API_KEY || config.openaiApiKey;

  let llmAnswer: string | null = null;
  try {
    if (geminiKey) {
      llmAnswer = await runGeminiToolLoop({
        apiKey: geminiKey,
        orderId,
        question,
        toolsCalled,
      });
    } else if (openaiKey) {
      llmAnswer = await runOpenAiToolLoop({
        apiKey: openaiKey,
        orderId,
        question,
        toolsCalled,
      });
    }
  } catch {
    llmAnswer = null;
  }

  // Always ensure grounded tool data is gathered for classification & auditability
  const order = (await executeTool('get_order_details', orderId, toolsCalled)) as OrderDetailsToolResult;
  const dispatch = (await executeTool('get_dispatch_status', orderId, toolsCalled)) as DispatchStatusToolResult;
  const eta = (await executeTool('get_rider_eta', orderId, toolsCalled)) as RiderEtaToolResult | null;
  const timeline = (await executeTool('get_order_timeline', orderId, toolsCalled)) as OrderTimelineEvent[];

  const delayReason = classifyDelayReason({ order, dispatch });
  const uniqueToolsCalled = [...new Set(toolsCalled)];

  return {
    order_id: orderId,
    status: order.status,
    delay_reason: delayReason,
    answer:
      llmAnswer ??
      buildGroundedAnswer({ order, dispatch, eta, delayReason }),
    tools_called: uniqueToolsCalled,
    grounded_data: {
      order,
      dispatch,
      eta,
      timeline,
    },
  };
}
