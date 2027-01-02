"use client";

import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { APPEARANCE_COOKIE, APPEARANCE_STORAGE, readAppearance, rotateAppearance, type Office, type AppearancePreference } from "@/lib/appearance";

type ViewMode = "grid" | "office";
type Appearance = { office: Office; setOffice: (office: Office) => void; viewMode: ViewMode; setViewMode: (mode: ViewMode) => void };
const Context = createContext<Appearance | null>(null);
const VIEW_KEY = "mc:agents-view";

function loginMarker(): string | null {
  // Cosmetic-only random nonce; the HttpOnly owner session remains separate.
  const prefix = APPEARANCE_COOKIE + "=";
  const value = document.cookie.split(";").map(v => v.trim()).find(v => v.startsWith(prefix));
  return value ? value.slice(prefix.length) : null;
}
export function useAppearance() {
  const value = useContext(Context);
  if (!value) throw new Error("useAppearance must be used within AppearanceProvider");
  return value;
}
export function AppearanceProvider({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const last = useRef<AppearancePreference>({theme:"midnight",office:"classic",loginEvent:null});
  const [office, setOfficeState] = useState<Office>("classic");
  const [viewMode, setViewModeState] = useState<ViewMode>("grid");
  const viewRef=useRef<ViewMode>("grid");
  const setOffice = useCallback((next: Office) => {
    setOfficeState(next);
    last.current={...last.current,office:next};
    try { localStorage.setItem(APPEARANCE_STORAGE,JSON.stringify(last.current)); } catch { /* unavailable or invalid browser storage; keep safe in-memory defaults */ }
  }, []);
  const setViewMode = useCallback((next: ViewMode) => {
    setViewModeState(next);
    viewRef.current=next;
    try { localStorage.setItem(VIEW_KEY,next); } catch { /* unavailable or invalid browser storage; keep safe in-memory defaults */ }
  }, []);

  useLayoutEffect(() => {
    let saved=last.current;
    let savedView: ViewMode=viewRef.current;
    let storedView:string|null=null;
    try {
      saved=readAppearance(localStorage.getItem(APPEARANCE_STORAGE),
        localStorage.getItem("mc:theme"),localStorage.getItem("mc:office"));
      storedView=localStorage.getItem(VIEW_KEY);
      if(storedView==="office"||storedView==="grid") savedView=storedView;
    } catch { /* private mode: in-memory appearance remains stable */ }
    const marker=pathname?.replace(/\/$/,"").endsWith("/login") ? null : loginMarker();
    const next=rotateAppearance(saved,marker);
    // Rotate the background, not the user's grid/office navigation preference.
    viewRef.current=savedView;
    last.current=next;
    try {
      localStorage.setItem(APPEARANCE_STORAGE,JSON.stringify(next));
      localStorage.setItem(VIEW_KEY,savedView);
    } catch { /* unavailable or invalid browser storage; keep safe in-memory defaults */ }
    document.documentElement.dataset.mcTheme=next.theme;
    setOfficeState(next.office);
    setViewModeState(savedView);
  }, [pathname]);

  const value=useMemo(()=>({office,setOffice,viewMode,setViewMode}),[office,setOffice,viewMode,setViewMode]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
