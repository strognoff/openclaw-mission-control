export const THEMES = ["midnight", "slate", "forest", "plum", "ember"] as const;
export const OFFICES = ["classic", "atrium", "workshop"] as const;
export type Theme = (typeof THEMES)[number];
export type Office = (typeof OFFICES)[number];

export function chooseDifferent<T extends string>(items: readonly T[], previous: T | null, random = Math.random): T {
  if (!items.length) throw new Error("At least one appearance option is required");
  const candidates = items.length > 1 && previous !== null ? items.filter((item) => item !== previous) : [...items];
  return candidates[Math.min(candidates.length - 1, Math.floor(random() * candidates.length))];
}

export function parseTheme(value: string | null): Theme | null {
  return THEMES.find((theme) => theme === value) ?? null;
}

export function parseOffice(value: string | null): Office | null {
  return OFFICES.find((office) => office === value) ?? null;
}

export const APPEARANCE_COOKIE = "mc_appearance_login";
export const APPEARANCE_STORAGE = "mc:appearance-v1";
export type AppearancePreference = { theme: Theme; office: Office; loginEvent: string | null };
const EVENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function readAppearance(raw: string | null, legacyTheme: string | null = null, legacyOffice: string | null = null): AppearancePreference {
  const fallback:AppearancePreference={theme:parseTheme(legacyTheme)??"midnight",office:parseOffice(legacyOffice)??"classic",loginEvent:null};
  if(!raw)return fallback;
  try {
    const v=JSON.parse(raw);
    const theme=parseTheme(v.theme), office=parseOffice(v.office);
    if(theme&&office)return {theme,office,loginEvent:typeof v.loginEvent==="string"&&EVENT.test(v.loginEvent)?v.loginEvent:null};
  } catch { /* unavailable or invalid browser storage; keep safe in-memory defaults */ }
  return fallback;
}
function seededFraction(value:string):number {
  let x=2166136261;
  for(let i=0;i<value.length;i++)x=Math.imul(x^value.charCodeAt(i),16777619);
  return (x>>>0)/4294967296;
}
/** A cosmetic server-issued login event rotates once; deterministic selection
 * makes simultaneous tabs given the same event and previous state agree. */
export function rotateAppearance(previous:AppearancePreference, loginEvent:string|null):AppearancePreference {
  if(!loginEvent||!EVENT.test(loginEvent)||loginEvent===previous.loginEvent)return previous;
  return {
    theme:chooseDifferent(THEMES,previous.theme,()=>seededFraction(loginEvent+":theme")),
    office:chooseDifferent(OFFICES,previous.office,()=>seededFraction(loginEvent+":office")),
    loginEvent,
  };
}
