import React from "react";

export function LibreCorsaMark({ className, title = "PITWALL RACE" }: { className?: string; title?: string }) {
  return <img className={className} src="./branding/pitwall-mark.webp" width={40} height={40} alt={title} />;
}
export function LibreCorsaLogo({ variant = "full", size = "md", className = "" }) {
  if (variant === "mark") return <LibreCorsaMark className={className} />;
  const height = size === "lg" ? 42 : size === "sm" ? 19 : 26;
  return <span className={className} style={{ display:"inline-flex", gap:".45em", alignItems:"center",
      fontSize:height, fontWeight:800, lineHeight:1, fontStyle:"italic", letterSpacing:"-.04em" }}>
    <img src="./branding/pitwall-wordmark.webp" style={{height:".89em",width:"auto"}} alt="PITWALL" />
    <span style={{color:"#d4ff00"}}>RACE</span>
  </span>;
}
