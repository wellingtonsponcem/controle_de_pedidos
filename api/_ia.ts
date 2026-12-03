// IA do bot Bemavi: Gemini primeiro, Groq de reserva (mesmo esquema do Finpo).
import { getSystemConfigValue } from './configuracoes';

const GEMINI_API = 'https://generativelanguage.googleapis.com/v1beta';
const GEMINI_MODELOS = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-flash-latest'];
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODELO_VISAO = 'meta-llama/llama-4-scout-17b-16e-instruct';

export type ParteIA = { text: string } | { inlineData: { mimeType: string; data: string } };

export async function chavesIA() {
  const gemini = process.env.GEMINI_API_KEY || await getSystemConfigValue('GEMINI_API_KEY').catch(() => null);
  const groq = process.env.GROQ_API_KEY || await getSystemConfigValue('GROQ_API_KEY').catch(() => null);
  return { gemini: gemini ? String(gemini).trim() : '', groq: groq ? String(groq).trim() : '' };
}

export function limparJson(raw: string) {
  let t = String(raw || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  t = t.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try {
    return JSON.parse(t);
  } catch {
    const i = t.indexOf('{');
    const f = t.lastIndexOf('}');
    if (i !== -1 && f > i) return JSON.parse(t.slice(i, f + 1));
    throw new Error('A IA não devolveu JSON válido.');
  }
}

async function gemini(chave: string, sistema: string, schema: any, partes: ParteIA[], prazoMs: number) {
  const fim = Date.now() + prazoMs;
  const erros: string[] = [];
  for (const modelo of GEMINI_MODELOS) {
    const resta = fim - Date.now();
    if (resta < 3000) break;
    try {
      const res = await fetch(`${GEMINI_API}/models/${modelo}:generateContent?key=${chave}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: sistema }] },
          contents: [{ parts: partes }],
          generationConfig: {
            temperature: 0,
            responseMimeType: 'application/json',
            responseSchema: schema,
            ...(modelo.includes('2.5') ? { thinkingConfig: { thinkingBudget: 0 } } : {})
          }
        }),
        signal: AbortSignal.timeout(Math.min(resta, 18000))
      });
      const json: any = await res.json().catch(() => ({}));
      const texto = (json?.candidates?.[0]?.content?.parts || []).filter((p: any) => p.text && !p.thought).pop()?.text;
      if (res.ok && texto) return limparJson(texto);
      erros.push(`${modelo}: ${json?.error?.message || res.statusText}`);
      if (res.status === 401 || res.status === 403) break;
    } catch (e: any) {
      erros.push(`${modelo}: ${e?.name === 'TimeoutError' ? 'demorou demais' : e?.message}`);
    }
  }
  throw new Error(`Gemini não respondeu (${erros.join('; ')})`);
}

async function groq(chave: string, sistema: string, schema: any, partes: ParteIA[], prazoMs: number) {
  const conteudo: any[] = partes.map((p) => 'text' in p
    ? { type: 'text', text: p.text }
    : { type: 'image_url', image_url: { url: `data:${p.inlineData.mimeType};base64,${p.inlineData.data}` } });
  const res = await fetch(GROQ_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${chave}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: GROQ_MODELO_VISAO,
      messages: [
        { role: 'system', content: `${sistema}\n\nResponda SOMENTE com JSON neste formato:\n${JSON.stringify(schema)}` },
        { role: 'user', content: conteudo }
      ],
      response_format: { type: 'json_object' },
      temperature: 0,
      max_tokens: 1500
    }),
    signal: AbortSignal.timeout(Math.max(4000, prazoMs))
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Groq (${res.status}): ${json?.error?.message || res.statusText}`);
  return limparJson(json?.choices?.[0]?.message?.content);
}

/** Gera JSON estruturado. Lança erro legível se nenhuma IA estiver configurada ou responder. */
export async function gerarJson(sistema: string, schema: any, partes: ParteIA[], prazoMs = 40000) {
  const { gemini: chaveGemini, groq: chaveGroq } = await chavesIA();
  if (!chaveGemini && !chaveGroq) {
    throw new Error('Nenhuma IA configurada. Cadastre GEMINI_API_KEY (ou GROQ_API_KEY) na Vercel.');
  }
  const inicio = Date.now();
  let erroGemini: Error | null = null;
  if (chaveGemini) {
    try {
      return await gemini(chaveGemini, sistema, schema, partes, chaveGroq ? prazoMs - 14000 : prazoMs);
    } catch (e: any) {
      erroGemini = e;
      if (!chaveGroq) throw e;
    }
  }
  try {
    return await groq(chaveGroq, sistema, schema, partes, prazoMs - (Date.now() - inicio) - 1000);
  } catch (e: any) {
    throw new Error(`${erroGemini ? erroGemini.message + ' | ' : ''}${e.message}`);
  }
}
