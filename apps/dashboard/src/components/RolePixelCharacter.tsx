"use client";

type Role = "Jarvis" | "Nova" | "Quinn" | "Rod";
type Character = { name: Role; color: string; dark: string; light: string };

/** Original 24×30 pixel people, one distinct silhouette per role.
 * Animation groups and baseline are stable across the three room backgrounds.
 */
export function RolePixelCharacter({ cast }: { cast: Character }) {
  const c=cast.color,d=cast.dark,l=cast.light;
  const outline="#152238", skin="#f3bd83", skinDark="#c47e59", ink="#202c3e";
  const head = cast.name === "Jarvis" ? <>
    {/* Finance: neatly combed hair, spectacles, shirt and tie. */}
    <path d="M6 3h12v2h2v9H4V5h2z" fill={outline}/>
    <path d="M6 4h5v2H7v2H5V5h1zM11 4h7v2h2v2h-9z" fill="#523b40"/>
    <path d="M6 8h12v6H6z" fill={skin}/><path d="M6 12h12v2H6z" fill={skinDark}/>
    <path d="M5 8h7v4H5zM13 8h6v4h-6zM11 9h3v1h-3z" fill={ink}/>
    <path d="M6 9h4v2H6zM14 9h4v2h-4z" fill={l}/>
    <g className="office-pixel-eyes" fill={outline}><path d="M8 9h1v2H8zM16 9h1v2h-1z"/></g>
    <path d="M10 12h4v1h-4z" fill="#7d4140"/>
  </> : cast.name === "Nova" ? <>
    {/* Operations: hard hat with lamp, headset and square utility visor. */}
    <path d="M6 1h11v2h3v3h3v3H1V6h3V3h2z" fill={outline}/>
    <path d="M6 2h11v2h3v3H3V5h3z" fill={c}/>
    <path d="M10 2h3v5h-3z" fill={l}/><path d="M3 7h18v2H3z" fill={d}/>
    <path d="M5 9h14v5H5z" fill={skin}/><path d="M5 13h14v1H5z" fill={skinDark}/>
    <path d="M4 9h2v5H4zM18 9h2v5h-2zM19 13h-5v1h5z" fill={ink}/>
    <g className="office-pixel-eyes" fill={outline}><path d="M8 10h2v2H8zM14 10h2v2h-2z"/></g>
    <path d="M10 13h3v1h-3z" fill="#813e39"/>
  </> : cast.name === "Quinn" ? <>
    {/* News and engineering: side-swept hair, purple headset, reporter mic. */}
    <path d="M5 4h3V2h9v2h3v9H4V6h1z" fill={outline}/>
    <path d="M7 3h10v2h3v3h-5V6h-4v2H6V5h1z" fill="#3b2b59"/>
    <path d="M7 8h10v6H7z" fill={skin}/><path d="M7 12h10v2H7z" fill={skinDark}/>
    <path d="M3 7h3v6H3zM18 7h3v6h-3zM3 7V5h2V3h3v1H7v2H5v1z" fill={c}/>
    <path d="M20 12h-6v1h6z" fill={ink}/>
    <g className="office-pixel-eyes" fill={outline}><path d="M9 9h2v2H9zM14 9h2v2h-2z"/></g>
  </> : <>
    {/* Creative producer: backwards cap, sweeping fringe, camera-ready grin. */}
    <path d="M6 1h11v2h4v4h3v2H3V5h3z" fill={outline}/>
    <path d="M6 2h10v2h4v3H4V5h2z" fill={c}/>
    <path d="M10 2h5v2h-5z" fill={l}/><path d="M19 7h4v1h-4z" fill={d}/>
    <path d="M4 8h16v6H4z" fill={skin}/><path d="M4 8h3v4H4zM17 8h3v4h-3z" fill="#6c3b43"/>
    <path d="M6 13h12v2H6z" fill={skinDark}/>
    <g className="office-pixel-eyes" fill={outline}><path d="M8 9h2v2H8zM14 9h2v2h-2z"/></g>
    <path d="M10 12h4v2h-4z" fill="#75413b"/><path d="M10 12h4v1h-4z" fill="#fff2d0"/>
  </>;
  return <svg className="office-pixel-character" data-character={cast.name.toLowerCase()}
      viewBox="0 0 24 30" shapeRendering="crispEdges" aria-hidden="true">
    <path d="M3 28h18v2H3z" fill="#162b42" opacity=".35"/>
    <g className="office-pixel-body">
      <g className="office-pixel-leg-a"><path d="M6 23h5v5H5v-2h1z" fill={outline}/><path d="M7 24h3v2H7z" fill={d}/><path d="M5 27h6v2H5z" fill={ink}/></g>
      <g className="office-pixel-leg-b"><path d="M13 23h5v3h1v2h-6z" fill={outline}/><path d="M14 24h3v2h-3z" fill={d}/><path d="M13 27h6v2h-6z" fill={ink}/></g>
      <path d="M8 14h8v2h3v9H5v-9h3z" fill={outline}/>
      <path d="M7 16h10v7H7z" fill={c}/><path d="M15 16h2v7h-2z" fill={d}/>
      {cast.name==="Jarvis" ? <><path d="M10 15h4v7h-4z" fill="#f4f4f5"/><path d="M11 16h2v5h-2z" fill={d}/><path d="M7 17h2v3H7z" fill={l}/></>
       :cast.name==="Nova" ? <><path d="M8 15h2v8H8zM14 15h2v8h-2z" fill={l}/><path d="M7 20h10v2H7z" fill={d}/></>
       :cast.name==="Quinn" ? <><path d="M8 15h8v3h-2v2h-4v-2H8z" fill={d}/><path d="M10 18h1v3h-1zM13 18h1v3h-1z" fill={l}/></>
       :<><path d="M7 17h10v2H7z" fill={l}/><path d="M10 15h4v2h-4z" fill={d}/><path d="M8 21h3v2H8z" fill={d}/></>}
      <g className="office-pixel-arm-a"><path d="M3 16h3v7H3z" fill={outline}/><path d="M4 17h2v4H4z" fill={d}/><path d="M3 21h3v2H3z" fill={skin}/></g>
      <g className="office-pixel-arm-b">
        <path d="M18 16h3v7h-3z" fill={outline}/><path d="M18 17h2v4h-2z" fill={d}/><path d="M18 21h3v2h-3z" fill={skin}/>
        {cast.name==="Jarvis"?<><path d="M18 18h5v8h-5z" fill={ink}/><path d="M19 19h3v2h-3z" fill="#8de2bd"/><path d="M19 22h1v1h-1zM21 22h1v1h-1zM19 24h3v1h-3z" fill={l}/></>
        :cast.name==="Nova"?<><path d="M18 18h6v7h-6z" fill={ink}/><path d="M19 19h4v4h-4z" fill="#74ddc6"/><path d="M20 21h2v1h-2z" fill={ink}/></>
        :cast.name==="Quinn"?<><path d="M19 16h4v4h-4z" fill={ink}/><path d="M19 17h4v2h-4z" fill={l}/><path d="M20 20h2v5h-2z" fill={ink}/></>
        :<><path d="M17 18h7v6h-7z" fill={ink}/><path d="M18 17h3v1h-3z" fill={l}/><path d="M20 19h4v4h-4z" fill="#6385a1"/><path d="M21 20h2v2h-2z" fill="#c9edff"/></>}
      </g>
      {head}
    </g>
  </svg>;
}
