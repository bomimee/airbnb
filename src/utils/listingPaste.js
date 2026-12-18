// The comparison card's "paste a listing page" box (PLAN P2-10): the add
// form's draft with what Claude read from the pasted text, and what to tell
// the host about it. Kept out of the component file so it exports components
// only.

// Numbers as the form's inputs hold them ("" when empty).
const formTextOf = (key, value) => {
  if (key === "privatePool") return value ? "yes" : "no";
  return String(value);
};

// `form` with every field Claude read (from POST .../competitors/extract's
// `fields`, keyed as the form). Fields it did not read keep what the host
// typed; the link, the day checked and the note are the host's.
export const formWithExtract = (form, fields) => {
  const next = { ...form };
  for (const [key, value] of Object.entries(fields ?? {})) {
    if (value === null || value === undefined || !Object.hasOwn(form, key)) continue;
    next[key] = formTextOf(key, value);
  }
  return next;
};

const amountOf = (value) => value.toLocaleString("en-US", { maximumFractionDigits: 2 });

// Lines for the host, in Korean: what was filled, Claude's note on the prices,
// and prices left out because they are not in USD.
export const extractNoticeOf = (result, { linkMissing = false } = {}) => {
  if (result.found === 0 && !result.otherCurrencyPrices) {
    return ["붙여 넣은 글에서 숙소 정보를 찾지 못했습니다. 숙소 페이지의 글을 붙여 넣었는지 확인하세요."];
  }
  const lines = [`Claude가 ${result.found}칸을 채웠습니다. 저장하기 전에 값을 확인하고 고치세요.${linkMissing ? " 링크는 직접 넣으세요." : ""}`];
  if (result.priceNote) lines.push(result.priceNote);
  if (result.otherCurrencyPrices) {
    const { weekdayPrice, weekendPrice, cleaningFee } = result.otherCurrencyPrices;
    const found = [
      weekdayPrice !== null && `평일 1박 ${amountOf(weekdayPrice)}`,
      weekendPrice !== null && `주말 1박 ${amountOf(weekendPrice)}`,
      cleaningFee !== null && `청소비 ${amountOf(cleaningFee)}`,
    ].filter(Boolean);
    const why = result.currency ? `가격이 ${result.currency}로 보여` : "가격의 통화를 알 수 없어";
    lines.push(`${why} 가격 칸은 비워 두었습니다(${found.join(", ")}). USD로 바꿔 넣으세요.`);
  }
  return lines;
};
