export async function vector(text) {
  if (!process.env.EMBEDDING_URL) return null;
  try {
    const res = await fetch(process.env.EMBEDDING_URL, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(600),
    });
    if (!res.ok) {
      await res.body.cancel();
      return null;
    }
    const vec = await res.json();
    if (
      !Array.isArray(vec) ||
      vec.length !== 384 ||
      !vec.every(Number.isFinite)
    )
      return null;
    const norm = Math.hypot(...vec);
    return norm > 0 ? vec.map((x) => x / norm) : null;
  } catch {
    return null;
  }
}
// Permit semantic generalization only within unambiguous public FAQ intents.
export function intent(s) {
  // Instructions following the question must match exactly.
  const end = s.indexOf("?");
  if (end >= 0 && s.slice(end + 1).trim()) {
    const base = intent(s.slice(0, end));
    return base ? base + "|" + s.slice(end + 1) : null;
  }
  const q = s
    .toLowerCase()
    .trim()
    .replace(/[?.!]+$/, "");
  if (
    /^(?:can|may) i (?:return (?:this|my|an) order|send (?:this|my|an) order back)$/.test(
      q,
    )
  )
    return "return_eligibility";
  if (
    /^(?:how (?:do|can) i (?:get|request|obtain) (?:a )?(?:refund|reimbursement)|how to (?:request|get) a refund|what is the process (?:for getting|to request) a refund)$/.test(
      q,
    )
  )
    return "refund_process";
  if (
    /^(?:how long (?:does a refund take|do refunds take)|what is the (?:refund timeline|refund processing time)|when will i receive my refund)$/.test(
      q,
    )
  )
    return "refund_duration";
  if (
    /^(?:how (?:do|can) i cancel (?:my|an) order|what is the order cancellation process)$/.test(
      q,
    )
  )
    return "cancel_order";
  return null;
}
