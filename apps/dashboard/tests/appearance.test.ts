import { describe, expect, it } from "vitest";
import { THEMES, OFFICES, chooseDifferent, readAppearance, rotateAppearance } from "../src/lib/appearance";
const FIRST="a0000000-0000-4000-8000-000000000001";
const SECOND="b0000000-0000-4000-8000-000000000002";
describe("login-bound dashboard appearance",()=>{
 it("rotates both palettes and rooms only for genuine new well-formed login IDs",()=>{
  const a=readAppearance(null);
  const b=rotateAppearance(a,FIRST);
  expect(b.theme).not.toBe(a.theme);expect(b.office).not.toBe(a.office);
  expect(THEMES).toContain(b.theme);expect(OFFICES).toContain(b.office);
  expect(rotateAppearance(b,FIRST)).toBe(b);
  expect(rotateAppearance(b,null)).toBe(b);
  expect(rotateAppearance(b,"success")).toBe(b);
  const c=rotateAppearance(b,SECOND);
  expect(c.theme).not.toBe(b.theme);expect(c.office).not.toBe(b.office);
 });
 it("restores durable browser state and migrates legacy valid values without rotating",()=>{
  const a=readAppearance(null,"forest","workshop");expect(a).toEqual({theme:"forest",office:"workshop",loginEvent:null});
  const b=rotateAppearance(a,FIRST);
  expect(readAppearance(JSON.stringify(b))).toEqual(b);
  expect(readAppearance("broken","invalid","invalid")).toEqual({theme:"midnight",office:"classic",loginEvent:null});
 });
 it("same previous and event yields deterministic agreement in separate tabs",()=>{
  const p=readAppearance(null);
  expect(rotateAppearance(p,FIRST)).toEqual(rotateAppearance({...p},FIRST));
 });
 it("never immediately repeats when more than one choice exists",()=>{
  for(const prev of THEMES) for(const random of [()=>0,()=>0.5,()=>0.99999]) expect(chooseDifferent(THEMES,prev,random)).not.toBe(prev);
  for(const prev of OFFICES) for(const random of [()=>0,()=>0.99999]) expect(chooseDifferent(OFFICES,prev,random)).not.toBe(prev);
 });
});

it("keeps normal and subdued ink text at WCAG AA contrast on each card palette",async()=>{
 const {readFileSync}=await import("node:fs");
 const css=readFileSync(new URL("../src/app/globals.css",import.meta.url),"utf8");
 const blocks=[css.match(/:root\s*\{([^}]+)\}/)?.[1], ...Array.from(css.matchAll(/html\[data-mc-theme="[^"]+"\]\s*\{([^}]+)\}/g)).slice(0,4).map(x=>x[1])];
 expect(blocks).toHaveLength(5);
 function luminance(rgb:number[]) {
   const s=rgb.map(v=>v/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);
   return .2126*s[0]+.7152*s[1]+.0722*s[2];
 }
 for(const block of blocks){
  expect(block).toBeTruthy();
  const colors=new Map(Array.from(block!.matchAll(/--mc-ink-(\d+):\s*(\d+ \d+ \d+)/g)).map(m=>[Number(m[1]),m[2].split(" ").map(Number)]));
  for(const token of [50,100,200,300,400,500,600]){
    const ratio=(luminance(colors.get(token)!)+.05)/(luminance(colors.get(900)!)+.05);
    expect(ratio).toBeGreaterThanOrEqual(4.5);
  }
 }
});
