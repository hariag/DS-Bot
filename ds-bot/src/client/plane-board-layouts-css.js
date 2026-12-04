export const PLANE_BOARD_LAYOUTS_CSS = `
.bt-plane-work-layout{min-width:0;color:var(--bt-ink);font-size:14px;line-height:1.45}
.bt-plane-work-layout small,.bt-plane-work-muted{display:block;margin:0;color:var(--bt-ink-2);font-size:13px;line-height:1.4}
.bt-plane-work-layout h4{display:flex;align-items:center;gap:8px;margin:0;font-size:14px;line-height:20px;font-weight:600;min-height:24px}
.bt-plane-work-layout button:focus-visible,.bt-plane-work-layout [tabindex]:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-plane-work-count{color:var(--bt-ink-2);font-variant-numeric:tabular-nums;font-weight:400}
.bt-plane-work-list{list-style:none;padding:0;margin:0;border:1px solid var(--bt-line);border-radius:10px;background:var(--bt-card)}
.bt-plane-work-list-item{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:16px;padding:12px 14px}
.bt-plane-work-list-item+.bt-plane-work-list-item{border-top:1px solid var(--bt-line)}
.bt-plane-work-list-item strong,.bt-plane-work-card strong,.bt-plane-work-link{overflow-wrap:anywhere}
.bt-plane-work-list-item strong,.bt-plane-work-card strong{display:block;margin-bottom:3px;font-weight:600}
.bt-plane-work-kanban,.bt-plane-work-scroll{max-width:100%;overflow:auto;border-radius:10px}
.bt-plane-work-kanban{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(208px,1fr);align-items:start;gap:12px;padding:2px 2px 10px}
.bt-plane-work-column{min-width:0;display:flex;flex-direction:column;gap:10px;padding:12px;border:1px solid var(--bt-line);border-radius:12px;background:var(--bt-sidebar)}
.bt-plane-work-card{min-width:0;display:block;width:100%;padding:10px 12px;border:1px solid var(--bt-line);border-radius:9px;background:var(--bt-card);text-align:left;color:inherit;font:inherit;cursor:pointer}
.bt-plane-work-card:hover,.bt-plane-work-link:hover{background:var(--bt-hover)}
.bt-plane-work-table{width:100%;min-width:580px;border-spacing:0;border:1px solid var(--bt-line);border-radius:10px;background:var(--bt-card)}
.bt-plane-work-table th,.bt-plane-work-table td{padding:10px 14px;text-align:left;vertical-align:top;border-bottom:1px solid var(--bt-line)}
.bt-plane-work-table th{background:var(--bt-sidebar);font-size:13px;font-weight:600;color:var(--bt-ink-2)}
.bt-plane-work-table tr:last-child td{border-bottom:0}
.bt-plane-work-link{display:inline-block;max-width:100%;padding:2px 3px;border:0;border-radius:4px;background:none;color:inherit;text-align:left;font:inherit;font-weight:500;cursor:pointer}
.bt-plane-work-unscheduled{display:flex;flex-direction:column;gap:6px;padding:9px 11px;border:1px solid var(--bt-line);border-radius:10px;background:var(--bt-card)}
.bt-plane-work-unscheduled>div{display:flex;flex-wrap:wrap;gap:4px 8px}
.bt-plane-work-calendar,.bt-plane-work-timeline{display:flex;flex-direction:column;gap:10px}
.bt-plane-work-toolbar,.bt-plane-work-actions,.bt-plane-work-period{display:flex;align-items:center;flex-wrap:wrap;gap:6px}
.bt-plane-work-toolbar{justify-content:space-between;gap:8px 16px}
.bt-plane-work-period{align-items:baseline;gap:10px}
.bt-plane-work-calendar-grid{min-width:456px;border:1px solid var(--bt-line);border-radius:10px;background:var(--bt-card)}
.bt-plane-work-weekdays,.bt-plane-work-days,.bt-plane-work-calendar-events{display:grid;grid-template-columns:repeat(7,minmax(0,1fr))}
.bt-plane-work-weekdays{padding:5px 0;background:var(--bt-sidebar);text-align:center;color:var(--bt-ink-2);font-size:12px}
.bt-plane-work-week{position:relative;border-top:1px solid var(--bt-line)}
.bt-plane-work-days{position:absolute;inset:0}
.bt-plane-work-day{padding:4px 6px;border-right:1px solid var(--bt-line);font-size:12px;color:var(--bt-ink-2)}
.bt-plane-work-day:last-child{border-right:0}
.bt-plane-work-day.is-outside{background:var(--bt-main);color:var(--bt-ink-3)}
.bt-plane-work-day time[aria-current]{color:var(--bt-accent);font-weight:600}
.bt-plane-work-calendar-events{position:relative;padding:26px 0 5px;grid-auto-rows:22px;pointer-events:none}
.bt-plane-work-event{--bt-plane-work-color:var(--bt-accent);display:block;height:21px;padding:0 6px;border:0;border-inline-start:2px solid var(--bt-plane-work-color);border-radius:5px;background:color-mix(in srgb,var(--bt-plane-work-color) 14%,var(--bt-card));color:var(--bt-ink);text-align:left;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font:inherit;font-size:12px;cursor:pointer}
.bt-plane-work-event:hover{background:color-mix(in srgb,var(--bt-plane-work-color) 23%,var(--bt-card))}
.bt-plane-work-event[data-priority="urgent"]{--bt-plane-work-color:var(--bt-danger)}
.bt-plane-work-event[data-priority="high"]{--bt-plane-work-color:var(--bt-star)}
.bt-plane-work-event[data-priority="low"]{--bt-plane-work-color:var(--bt-ink-3)}
.bt-plane-work-event.is-cut-start{border-inline-start-style:dashed}
.bt-plane-work-event.is-cut-end{border-inline-end:1px dashed var(--bt-plane-work-color)}
.bt-plane-work-calendar-event{margin-inline:2px;align-self:start;pointer-events:auto}
.bt-plane-work-scale[aria-pressed="true"]{background:var(--bt-active)}
.bt-plane-work-timeline-chart{display:grid;width:max-content;border:1px solid var(--bt-line);border-radius:10px;background:var(--bt-card)}
.bt-plane-work-axis-title,.bt-plane-work-axis,.bt-plane-work-track,.bt-plane-work-timeline-title{position:relative;border-bottom:1px solid var(--bt-line)}
.bt-plane-work-axis-title,.bt-plane-work-timeline-title{position:sticky;left:0;z-index:1;padding:6px 8px;border-right:1px solid var(--bt-line);background:var(--bt-card)}
.bt-plane-work-axis-title,.bt-plane-work-axis{background:var(--bt-sidebar);color:var(--bt-ink-2);font-size:12px}
.bt-plane-work-axis span{position:absolute;top:0;height:100%;padding:6px 4px;border-inline-start:1px solid var(--bt-line);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bt-plane-work-timeline-row{display:contents}
.bt-plane-work-timeline-title{min-height:45px}
.bt-plane-work-track{background-image:linear-gradient(to right,var(--bt-line) 1px,transparent 1px)}
.bt-plane-work-timeline-event{position:absolute;top:50%;transform:translateY(-50%)}
.bt-plane-work-today-line{position:absolute;top:0;bottom:0;width:1px;background:var(--bt-accent);opacity:.55}
`
