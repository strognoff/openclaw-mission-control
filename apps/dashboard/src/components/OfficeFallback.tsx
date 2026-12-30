"use client";
/** Original isometric cutaway drawing; used when private generated art is unavailable. */
export function OfficeFallback() {
  return <svg viewBox="0 0 1000 562.5" className="office-pixel-backdrop" aria-hidden="true">
    <defs>
      <pattern id="officePattern" width="24" height="13" patternUnits="userSpaceOnUse" patternTransform="skewY(26)"><rect width="24" height="13" fill="#c28c58"/><path d="M0 0H24M0 0V13" stroke="#a97448" strokeWidth=".7"/></pattern>
      <linearGradient id="officeSkies" x2="0" y2="1"><stop stopColor="#2d4b68"/><stop offset="1" stopColor="#15283e"/></linearGradient>
    </defs>
    <rect width="1000" height="563" fill="url(#officeSkies)"/>
    <path d="M110 335 500 110 890 335 500 555Z" fill="#0d233a" opacity=".55" transform="translate(7 4)"/>
    <path d="M110 313 500 88 890 313 500 537Z" fill="url(#officePattern)" stroke="#7b543b" strokeWidth="2"/>
    <path d="M110 313 500 537 500 551 110 327Z" fill="#835239"/>
    <path d="M500 537 890 313 890 327 500 551Z" fill="#654333"/>
    <path d="M110 313V178L500 0V88Z" fill="#b7c5c8"/>
    <path d="M500 0 890 178V313L500 88Z" fill="#91a4b0"/>
    <path d="M110 178 500 0 890 178" stroke="#eef0e9" strokeWidth="8" fill="none"/>
    <path d="M110 313 500 88 890 313" stroke="#607889" strokeWidth="6" fill="none"/>
    {[0,1,2].map(i=><g key={i} transform={`translate(${150+i*112} ${180-i*51}) skewY(-26)`}><rect width="82" height="76" fill="#f2f1dd"/><rect x="5" y="5" width="72" height="66" fill="#6398b6"/><path d="M41 5V71M5 38H77" stroke="#e6ede4" strokeWidth="4"/><path d="m10 56 21-33 16 15 22-25" fill="none" stroke="#a5c7d4" strokeWidth="5" opacity=".7"/></g>)}
    {[0,1,2].map(i=><g key={i} transform={`translate(${540+i*105} ${33+i*48}) skewY(26)`}><rect width="81" height="76" fill="#e3e2d4"/><rect x="5" y="5" width="71" height="66" fill="#6d9fba"/><path d="M40 5V71M5 38H76" stroke="#e6ede4" strokeWidth="4"/></g>)}
    {[[255,246],[405,180],[615,233],[765,313]].map(([x,y],i)=><g key={i} transform={`translate(${x} ${y})`}>
      <path d="M-60 0 -10-28 65 15 15 44Z" fill="#8c5b3b" stroke="#765039" strokeWidth="2"/>
      <path d="M-60 0 15 44 15 54-60 11Z" fill="#77472e"/>
      <path d="M15 44 65 15 65 25 15 54Z" fill="#5e3a29"/>
      <path d="M-55 10v34l8 5V15M58 25v28l-7 4V29M9 52v33l7-4V50" stroke="#684e47" strokeWidth="5" fill="none"/>
      <path d="M-28-17-3-32 30-14 6 2Z" fill="#283f59"/><path d="M-26-19V-49L9-29V1Z" fill="#132c43"/><path d="M-21-42 4-28V-7L-21-21Z" fill="#76c9c4"/><path d="M7 5h12l-5 5H3Z" fill="#213b50"/>
      <path d="M20 24 37 15 52 24 35 34Z" fill="#e1daca"/>
      <path d="M-13 42 5 32 21 40 3 51Z" fill="#264260"/><path d="M-13 42 3 51 3 67-13 58Z" fill="#172d47"/><path d="M3 51 21 40V55L3 67Z" fill="#324d70"/><path d="M3 67 3 76M-5 78 3 73 12 78" stroke="#1f3043" strokeWidth="4"/>
    </g>)}
    <g transform="translate(445 390)"><path d="M-85-17-40-44 63 14 19 40Z" fill="#354d69"/><path d="M-85-17 19 40v22L-85 4Z" fill="#253c57"/><path d="M19 40 63 14v22L19 62Z" fill="#1f3450"/><path d="M-85-17v-28l104 58v27Z" fill="#48637c"/><path d="M-22 39 17 16 62 42 22 65Z" fill="#be8651" stroke="#855333" strokeWidth="3"/></g>
    {[[145,294],[854,300],[500,120]].map(([x,y],i)=><g key={i} transform={`translate(${x} ${y})`}><path d="M-13-5h26L9 22H-9Z" fill="#96644d"/><path d="M-5-8-22-20-25-35-10-27-6-42 2-48 8-29 24-29 20-15 7-8Z" fill="#53845e"/><path d="M0-9V-38" stroke="#365c4e" strokeWidth="3"/></g>)}
  </svg>;
}
