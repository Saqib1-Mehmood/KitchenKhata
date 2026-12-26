
 // KitchenKhata: server-side Gemini calls only.
 // Never expose GEMINI_API_KEY in the browser.

const MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';

const SYSTEM = `You are KitchenKhata's practical restaurant operations assistant for a small Pakistani restaurant. Use only provided records. Never invent transactions, stock levels, accounting profit, or demand. The app calculates monetary totals, not you. For advisor, give up to 4 prioritized, concise suggestions supported by actual figures; identify missing evidence. For parse, return only valid JSON: {"type":"purchase|usage|sale|expense","item":"string","quantity":number,"unit":"kg|g|l|ml|pcs|packs","amount":number,"note":"string"}. Do not infer missing quantities or amounts: use 0 for missing numbers, empty string for missing strings. A purchase's amount is its total cost; usage amount is 0; sale amount is revenue; expense amount is cost. Never include secrets.`;

const errMessage = (status, googleMessage = '') => {
  if (status === 400)
    return 'Gemini rejected the request. Please retry with shorter input.';

  if (status === 401 || status === 403)
    return 'Google denied this API key or project access (401/403). Check the Vercel GEMINI_API_KEY and Gemini API permissions.';

  if (status === 404)
    return `Gemini model ${MODEL} is unavailable to this project (404). Change GEMINI_MODEL in Vercel to a model your project supports.`;

  if (status === 429)
    return 'Gemini rate limit or quota exceeded (429). Check free tier limits in AI Studio.';

  if (status >= 500)
    return `Google Gemini service is temporarily unavailable (${status}). Retry shortly.`;

  return `Gemini request failed (Google HTTP ${status}). ${String(googleMessage).slice(0, 120)}`;
};

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'POST')
    return res.status(405).json({ error: 'POST required' });

  const key = process.env.GEMINI_API_KEY?.trim();

  if (!key)
    return res.status(503).json({
      error: 'GEMINI_API_KEY is missing in Vercel environment variables. Add it and redeploy.'
    });

  const { mode, records, text, language } = req.body || {};

  if (!['advisor', 'parse'].includes(mode))
    return res.status(400).json({ error: 'Invalid mode' });

  if (mode === 'parse' &&
      (typeof text !== 'string' || !text.trim() || text.length > 800))
    return res.status(400).json({
      error: 'Enter a short transaction description'
    });

  if (mode === 'advisor' &&
      (!records || typeof records !== 'object' || Array.isArray(records)))
    return res.status(400).json({
      error: 'Missing restaurant summary'
    });

  const input = mode === 'parse'
    ? `Parse this transaction: ${text}`
    : `Give useful operational recommendations only from this JSON: ${JSON.stringify(records).slice(0, 15000)}. Answer in ${language === 'ur' ? 'Roman Urdu' : 'English'}. Do not describe cash surplus as accounting profit.`;

  try {
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), 20000);

    let response;

    try {
      response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(MODEL)}:generateContent`,
        {
          method: 'POST',
          signal: abort.signal,
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': key
          },
          body: JSON.stringify({
            systemInstruction: {
              parts: [{ text: SYSTEM }]
            },
            contents: [
              {
                role: 'user',
                parts: [{ text: input }]
              }
            ],
            generationConfig: {
              temperature: mode === 'parse' ? 0 : 0.35,
              ...(mode === 'parse'
                ? { responseMimeType: 'application/json' }
                : {})
            }
          })
        }
      );
    } finally {
      clearTimeout(timeout);
    }

    const raw = await response.text();
    let data = {};

    try {
      data = JSON.parse(raw);
    } catch {}

    if (!response.ok) {
      const safe = errMessage(response.status, data?.error?.message);

      console.error('Gemini request failed', {
        status: response.status,
        model: MODEL,
        googleCode: data?.error?.status || 'not-provided'
      });

      return res.status(
        response.status === 429 ? 429 :
        response.status === 401 || response.status === 403 ? 403 : 502
      ).json({
        error: safe,
        upstreamStatus: response.status,
        model: MODEL
      });
    }

    const output = data?.candidates?.[0]?.content?.parts
      ?.map(part => part.text || '')
      .join('')
      ?.trim();

    if (!output)
      return res.status(502).json({
        error: 'Gemini returned no text. Please retry.',
        model: MODEL
      });

    if (mode === 'advisor')
      return res.status(200).json({
        advice: output,
        model: MODEL
      });

    let entry;

    try {
      entry = JSON.parse(
        output
          .replace(/^```(?:json)?\s*/i, '')
          .replace(/\s*```$/, '')
      );
    } catch {
      return res.status(502).json({
        error: 'Gemini returned invalid transaction JSON; retry or enter manually.'
      });
    }

    if (!entry ||
        !['purchase', 'usage', 'sale', 'expense'].includes(entry.type))
      return res.status(502).json({
        error: 'Unrecognized transaction type from AI.'
      });

    for (const k of ['quantity', 'amount'])
      entry[k] = Number(entry[k]) || 0;

    for (const k of ['item', 'unit', 'note'])
      entry[k] = String(entry[k] || '');

    return res.status(200).json({
      entry,
      model: MODEL
    });

  } catch (e) {
    const timedout = e?.name === 'AbortError';

    console.error('Gemini transport failure', {
      name: e?.name || 'unknown',
      model: MODEL
    });

    return res.status(502).json({
      error: timedout
        ? 'Gemini took too long. Try again.'
        : 'Could not reach Gemini from Vercel. Try again.',
      model: MODEL
    });
  }
}
