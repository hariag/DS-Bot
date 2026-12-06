// Scoped equivalents for the desktop renderer, where the Harness theme is not loaded.
export const PLANE_BOARD_CSS = `
.bt-plane-board-mask{--bt-plane-board-edge:16px;--bt-plane-board-frame-top:var(--dsh-frame-top-clearance,var(--bt-top-clearance,0px));padding:max(var(--bt-plane-board-edge),var(--bt-plane-board-frame-top),env(safe-area-inset-top,0px)) max(var(--bt-plane-board-edge),env(safe-area-inset-right,0px)) max(var(--bt-plane-board-edge),env(safe-area-inset-bottom,0px)) max(var(--bt-plane-board-edge),env(safe-area-inset-left,0px))}
html:is([data-windows-titlebar],[data-platform=darwin]):not([data-fullscreen]) .bt-plane-board-mask{--bt-plane-board-frame-top:var(--dsh-frame-top-clearance,var(--bt-titlebar-h,var(--dsb-band,40px)))}
.bt-plane-board-dialog{--bt-plane-board-gutter:clamp(12px,2vw,24px);box-sizing:border-box;width:min(1560px,100%);height:min(900px,100%);max-height:100%;min-width:0;border:0;border-radius:var(--dsw-radius-panel,28px);corner-shape:superellipse(1.5);background:var(--dsw-alias-bg-layer-1,var(--bt-main));box-shadow:var(--dsw-elevation-panel,var(--bt-dialog-shadow));font-family:var(--dsw-font-family,var(--bt-font))}
.bt-plane-board-dialog.bt-plane-board-picker{width:min(420px,100%);height:auto}
.bt-plane-board-picker>.bt-plane-board-content{padding-block:12px 16px}
.bt-plane-board-dialog>.bt-ui-dialog-head{flex:none;align-items:flex-start;gap:12px;padding:16px var(--bt-plane-board-gutter);border-block-end:.5px solid var(--dsw-alias-border-l3,var(--bt-line-2))}
.bt-plane-board-dialog .bt-ui-dialog-title{min-width:0;overflow-wrap:anywhere;font-size:18px;line-height:24px;font-weight:500}
.bt-plane-board-dialog .bt-ui-dialog-close{box-sizing:border-box;width:28px;height:28px;border-radius:var(--dsw-radius-sm,8px);corner-shape:superellipse(1.5)}
.bt-plane-board-content{flex:1;min-width:0;min-height:0;overflow:auto;scrollbar-gutter:stable;overflow-anchor:none;padding:0 var(--bt-plane-board-gutter) 16px;font-size:13px;line-height:20px}
.bt-plane-board-initial{display:grid;align-content:center;justify-items:center;gap:12px;padding-block:16px}
.bt-plane-board-content[data-initial]>.bt-plane-board-load{min-height:100%}
.bt-plane-board-list{min-width:0}
.bt-plane-board-list[hidden]{display:none}
.bt-plane-board-controls{display:grid;gap:8px;padding-block:12px;margin-block-end:12px;border-block-end:.5px solid var(--dsw-alias-border-l3,var(--bt-line-2));background:var(--dsw-alias-bg-layer-1,var(--bt-main))}
.bt-plane-board-toolbar,.bt-plane-board-actions,.bt-plane-board-detail-nav{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0}
.bt-plane-board-toolbar:first-child{justify-content:space-between}
.bt-plane-board-layout-select{flex:none;max-width:100%}
.bt-plane-board-actions{margin-inline-start:auto}
.bt-plane-board-dialog :is(.bt-soft,.bt-send,.bt-sel,.bt-ui-search){box-sizing:border-box;min-height:36px;max-width:100%;border-radius:var(--dsw-radius-md,12px);corner-shape:superellipse(1.5);font-size:13px;line-height:20px;font-weight:500}
.bt-plane-board-dialog .bt-plane-board-search{flex:1 1 160px;max-width:320px;min-width:min(128px,100%)}
.bt-plane-board-toolbar>.bt-send{margin-inline-start:auto}
.bt-plane-board-dialog :is(.bt-soft,.bt-send){height:auto;padding:7px 12px;white-space:normal;text-align:center;overflow-wrap:anywhere}
.bt-plane-board-dialog :is(.bt-sel,.bt-ui-search){border-width:.5px}
.bt-plane-board-dialog .bt-sel-caret{color:inherit}
.bt-plane-board-link{display:inline-flex;align-items:center;min-height:36px;max-width:100%;gap:6px;padding-inline:4px;color:color-mix(in srgb,var(--dsw-alias-link,var(--bt-accent)) 88%,var(--dsw-alias-label-primary,var(--bt-ink)));font-weight:500;text-decoration:none;overflow-wrap:anywhere}
.bt-plane-board-link svg,.bt-plane-board-refresh svg{inline-size:16px;block-size:16px;flex:none}
.bt-plane-board-link:focus-visible{text-decoration:underline dotted;text-underline-offset:3px}
.bt-plane-board-refresh{gap:6px}
.bt-plane-board-refresh[aria-disabled=true]{cursor:progress;color:var(--bt-ink-2)}
.bt-plane-board-views{box-sizing:border-box;max-width:100%;min-width:0;padding:4px;border-radius:var(--dsw-radius-lg,16px);corner-shape:superellipse(1.5)}
.bt-plane-board-views .bt-thumb,.bt-plane-board-views button{border-radius:var(--dsw-radius-md,12px);corner-shape:superellipse(1.5)}
.bt-plane-board-views button{min-height:28px;min-width:0;padding:4px 8px;font-size:13px;line-height:20px;font-weight:500;white-space:normal;overflow-wrap:anywhere}
div.bt-menu.bt-sel-menu.bt-plane-board-menu{isolation:isolate;padding:4px;border:0;border-radius:var(--dsw-radius-lg,16px);corner-shape:superellipse(1.5);background:transparent;box-shadow:var(--dsw-elevation-panel,var(--bt-dialog-shadow))}
.bt-plane-board-menu::before{content:"";position:absolute;inset:0;z-index:-1;pointer-events:none;border-radius:inherit;corner-shape:inherit;background:var(--dsw-menu-surface-fill,var(--bt-card));backdrop-filter:var(--dsw-menu-backdrop-filter,none)}
.bt-plane-board-menu button.bt-sel-opt{min-height:32px;border-radius:var(--dsw-radius-md,12px);corner-shape:superellipse(1.5);font-size:13px;line-height:20px;font-weight:500}
.bt-plane-board-menu button.bt-sel-opt[aria-selected=true]{background:var(--bt-hover)}
.bt-plane-board-detail{max-width:880px;margin:12px auto 0}
.bt-plane-board-detail-nav{justify-content:space-between;margin-block-end:12px}
.bt-plane-board-dialog .bt-set-card{box-shadow:none;border:.5px solid var(--dsw-alias-settings-card-stroke,var(--bt-line-2));border-radius:var(--dsw-radius-xl,20px);corner-shape:superellipse(1.5);background:var(--dsw-alias-settings-card-fill,var(--bt-card))}
.bt-plane-board-dialog .bt-set-section h3{font-size:14px;line-height:20px;font-weight:500}
.bt-plane-board-dialog .bt-set-row{min-width:0;gap:8px}
.bt-plane-board-dialog .bt-set-row>.bt-set-copy{min-width:0;overflow-wrap:anywhere}
.bt-plane-board-dialog .bt-set-row>.bt-set-control{min-width:0;max-width:100%}
.bt-plane-board-dialog .bt-plane-board-field{align-items:stretch;gap:6px}
.bt-plane-board-field>.bt-set-copy{flex:none}
.bt-plane-board-dialog .bt-plane-board-input{box-sizing:border-box;width:100%;min-width:0;min-height:32px;border-width:.5px;border-radius:var(--dsw-radius-md,12px);corner-shape:superellipse(1.5);font-size:13px;line-height:20px}
.bt-plane-board-dialog .bt-plane-board-area{height:auto;min-height:80px;padding:8px 10px;resize:vertical;border-radius:var(--dsw-radius-lg,16px)}
.bt-plane-board-check{flex:none;margin:0;inline-size:16px;block-size:16px;accent-color:var(--bt-accent);border-radius:var(--dsw-radius-xs,4px)}
.bt-plane-board-field-error{margin:0 12px 8px;overflow-wrap:anywhere}
.bt-plane-board-feedback{margin:0;overflow-wrap:anywhere}
.bt-plane-board-detail>.bt-plane-board-feedback{margin-block-end:12px}
.bt-plane-board-load{display:grid;align-content:center;justify-items:center;gap:12px;min-height:160px;max-width:460px;margin-inline:auto;padding-block:16px;text-align:center;overflow-wrap:anywhere}
.bt-plane-board-loading{display:inline-flex;color:var(--bt-ink-2)}
.bt-plane-board-loading svg{inline-size:24px;block-size:24px}
.bt-plane-board-refresh[aria-busy=true] svg,.bt-plane-board-loading svg{animation:bt-plane-board-spin 1s linear infinite}
.bt-plane-board-skeleton{padding-block:12px}
.bt-plane-board-skeleton-rows{display:grid;gap:8px}
.bt-plane-board-skeleton-rows span{display:block;height:40px;border-radius:var(--dsw-radius-md,12px);corner-shape:superellipse(1.5);background:var(--dsw-alias-bg-layer-2,var(--bt-hover))}
.bt-plane-board-dialog :is(button,input,textarea,a):focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
@keyframes bt-plane-board-spin{to{transform:rotate(1turn)}}
@media (hover:hover){.bt-plane-board-link:hover{text-decoration:underline dotted;text-underline-offset:3px}}
@media (hover:none){.bt-plane-board-dialog .bt-soft:hover{background:var(--bt-hover)}.bt-plane-board-dialog .bt-ui-dialog-close:hover{background:transparent;color:var(--bt-ink-2)}.bt-plane-board-dialog .bt-sel[aria-expanded=false]:hover:not(:disabled){background:var(--bt-card);border-color:var(--bt-line-2)}.bt-plane-board-dialog .bt-seg button[aria-pressed=false]:hover:not(:disabled){color:var(--bt-ink-2)}.bt-plane-board-menu button.bt-sel-opt[aria-selected=false]:hover{background:transparent}}
@media (min-width:740px) and (min-height:540px){.bt-plane-board-controls{position:sticky;top:0;z-index:3}}
@media (max-width:600px){.bt-plane-board-mask{--bt-plane-board-edge:8px}.bt-plane-board-actions,.bt-plane-board-toolbar>.bt-send{margin-inline-start:0}.bt-plane-board-dialog .bt-plane-board-search{max-width:none}}
@media (pointer:coarse){.bt-plane-board-dialog :is(.bt-ui-search-input,.bt-plane-board-input){font-size:16px;line-height:22px}.bt-plane-board-dialog :is(.bt-soft,.bt-send,.bt-sel,.bt-ui-search,.bt-ui-dialog-close),.bt-plane-board-views button,.bt-plane-board-menu button.bt-sel-opt,.bt-plane-board-link{min-height:40px}.bt-plane-board-dialog .bt-ui-dialog-close{min-width:40px;border-radius:var(--dsw-radius-md,12px)}}
@media (prefers-reduced-motion:reduce){.bt-plane-board-refresh[aria-busy=true] svg,.bt-plane-board-loading svg{animation:none}}
`
