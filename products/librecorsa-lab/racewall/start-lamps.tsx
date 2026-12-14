import React from "react";

export function StartLamps({ count, label = "重启发车灯", className = "" }: { count: number; label?: string; className?: string }) {
  return <div role="img" aria-label={label} className={`ai-drill-lights ${className}`}>
    {[0, 1, 2, 3, 4].map(i => <i key={i} data-lit={i < count} aria-hidden="true" />)}
  </div>;
}

export function WarmupLamp({ className = "" }: { className?: string }) {
  return <div role="img" aria-label="暖胎圈绿灯" className={`ai-drill-lights ai-drill-lights--green ${className}`}>
    <i data-lit="true" aria-hidden="true" />
  </div>;
}
