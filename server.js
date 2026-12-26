"use strict";

const http = require("node:http");

const MAX_BODY_BYTES = 32 * 1024;
const MAX_REQUESTS_PER_MINUTE = 20;
const RATE_WINDOW_MS = 60_000;

function jsonResponse(response, status, body, extraHeaders = {}) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders,
  });
  response.end(JSON.stringify(body));
}

function createServer({
  apiKey = process.env.OPENAI_API_KEY,
  model = process.env.OPENAI_MODEL || "gpt-4.1-mini",
  fetchImpl = globalThis.fetch,
  allowedOrigin = process.env.CORS_ORIGIN || "",
} = {}) {
  const rateLimits = new Map();

  return http.createServer(async (request, response) => {
    const origin = request.headers.origin;
    if (origin && allowedOrigin && origin !== allowedOrigin) {
      jsonResponse(response, 403, { success: false, error: "المصدر غير مسموح." });
      return;
    }

    const corsHeaders = origin && origin === allowedOrigin
      ? { "access-control-allow-origin": allowedOrigin, vary: "Origin" }
      : {};

    if (request.method === "OPTIONS") {
      response.writeHead(204, {
        ...corsHeaders,
        "access-control-allow-methods": "POST, GET, OPTIONS",
        "access-control-allow-headers": "content-type",
        "access-control-max-age": "600",
      });
      response.end();
      return;
    }

    const path = new URL(request.url, "http://localhost").pathname;
    if (request.method === "GET" && path === "/health") {
      jsonResponse(response, 200, { success: true }, corsHeaders);
      return;
    }
    if (request.method !== "POST" || path !== "/api/ai/diagnose") {
      jsonResponse(response, 404, { success: false, error: "المسار غير موجود." }, corsHeaders);
      return;
    }

    if (!apiKey) {
      jsonResponse(response, 503, {
        success: false,
        error: "الخادم غير مهيأ: أضف OPENAI_API_KEY إلى أسرار بيئة الاستضافة.",
      }, corsHeaders);
      return;
    }
    if (typeof fetchImpl !== "function") {
      jsonResponse(response, 503, { success: false, error: "يتطلب الخادم Node.js 18 أو أحدث." }, corsHeaders);
      return;
    }

    const clientAddress = request.socket.remoteAddress || "unknown";
    const now = Date.now();
    const recentRequests = (rateLimits.get(clientAddress) || [])
      .filter((timestamp) => now - timestamp < RATE_WINDOW_MS);
    if (recentRequests.length >= MAX_REQUESTS_PER_MINUTE) {
      jsonResponse(response, 429, {
        success: false,
        error: "تم تجاوز عدد الطلبات مؤقتًا. انتظر دقيقة ثم حاول مجددًا.",
      }, corsHeaders);
      return;
    }
    recentRequests.push(now);
    rateLimits.set(clientAddress, recentRequests);

    let rawBody = "";
    try {
      for await (const chunk of request) {
        rawBody += chunk;
        if (Buffer.byteLength(rawBody, "utf8") > MAX_BODY_BYTES) {
          jsonResponse(response, 413, { success: false, error: "حجم الطلب أكبر من المسموح." }, corsHeaders);
          return;
        }
      }

      const input = JSON.parse(rawBody);
      const question = typeof input.question === "string" ? input.question.trim() : "";
      if (!question || question.length > 2000) {
        jsonResponse(response, 400, {
          success: false,
          error: "أرسل سؤالًا نصيًا لا يتجاوز 2000 حرف.",
        }, corsHeaders);
        return;
      }

      const vehicle = input.vehicle && typeof input.vehicle === "object" ? input.vehicle : {};
      const diagnostics = input.diagnostics && typeof input.diagnostics === "object"
        ? input.diagnostics
        : {};
      const history = Array.isArray(input.history)
        ? input.history.slice(-8).filter((message) =>
          message &&
          ["user", "assistant"].includes(message.role) &&
          typeof message.content === "string"
        ).map((message) => ({
          role: message.role,
          content: message.content.slice(0, 2000),
        }))
        : [];
      const vehicleSummary = {
        make: String(vehicle.make || "Toyota").slice(0, 40),
        model: String(vehicle.model || "Avalon").slice(0, 40),
        year: Number.isInteger(vehicle.year) ? vehicle.year : 2015,
        engine: String(vehicle.engine || "2GR-FE V6 3.5L").slice(0, 80),
      };
      const diagnosticSummary = {
        dtcCodes: String(diagnostics.dtcCodes || "").slice(0, 800),
        symptoms: String(diagnostics.symptoms || "").slice(0, 1200),
        liveData: diagnostics.liveData && typeof diagnostics.liveData === "object"
          ? diagnostics.liveData
          : {},
      };

      const messages = [
        ...history,
        {
          role: "user",
          content: [
            `السيارة: ${JSON.stringify(vehicleSummary)}`,
            `بيانات التشخيص: ${JSON.stringify(diagnosticSummary)}`,
            `سؤال المستخدم: ${question}`,
          ].join("\n"),
        },
      ];
      const upstream = await fetchImpl("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model,
          instructions: [
            "أنت مساعد معلوماتي لتفسير أعطال السيارات، وأجب باللغة العربية الواضحة.",
            "حلل أكواد OBD-II وبيانات الحساسات للسيارة المحددة دون الجزم بسبب العطل.",
            "اذكر الفحوصات الآمنة التالية، ونبّه إلى الرجوع لفني عند الأعطال الخطرة.",
            "لا توصي بتعطيل أنظمة السلامة أو تنفيذ إصلاح/معايرة غير موثقة.",
          ].join(" "),
          input: messages,
          max_output_tokens: 700,
        }),
        signal: AbortSignal.timeout(55_000),
      });

      const upstreamBody = await upstream.json().catch(() => ({}));
      if (!upstream.ok) {
        const upstreamMessage = upstreamBody.error?.message;
        const status = upstream.status === 429 ? 429 : 502;
        jsonResponse(response, status, {
          success: false,
          error: status === 429
            ? "خدمة الذكاء الاصطناعي مشغولة أو تجاوزت حد الاستخدام."
            : "تعذر الحصول على إجابة من خدمة الذكاء الاصطناعي.",
        }, corsHeaders);
        if (upstreamMessage) console.error("OpenAI request failed:", upstream.status, upstreamMessage);
        return;
      }

      const answer = typeof upstreamBody.output_text === "string"
        ? upstreamBody.output_text.trim()
        : (upstreamBody.output || [])
          .flatMap((item) => item.content || [])
          .filter((item) => item.type === "output_text" && typeof item.text === "string")
          .map((item) => item.text)
          .join("\n")
          .trim();

      if (!answer) {
        jsonResponse(response, 502, {
          success: false,
          error: "وصل رد فارغ من خدمة الذكاء الاصطناعي.",
        }, corsHeaders);
        return;
      }

      jsonResponse(response, 200, { success: true, answer }, corsHeaders);
    } catch (error) {
      if (response.headersSent) return;
      const malformedJson = error instanceof SyntaxError;
      jsonResponse(response, malformedJson ? 400 : 500, {
        success: false,
        error: malformedJson
          ? "صيغة الطلب غير صالحة."
          : "تعذر معالجة الطلب. حاول مرة أخرى.",
      }, corsHeaders);
      if (!malformedJson) console.error("Diagnosis request failed:", error.message);
    }
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error("PORT must be an integer from 1 to 65535.");
    process.exitCode = 1;
  } else {
    createServer().listen(port, "0.0.0.0", () => {
      console.log(`SHAKHES AI backend listening on port ${port}`);
    });
  }
}

module.exports = { createServer };
