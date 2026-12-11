/* ==========================================================================
   页间 v6 · SF Symbols 风格单线/实心 SVG 图标库（ES Module）
   统一 24×24 视口、1.75px 圆头描边，彻底零书脊图标
   ========================================================================== */

export const ICONS = {
  // 主导航
  'library': '<rect x="3.5" y="4.5" width="7" height="15" rx="1.6"/><rect x="13.5" y="4.5" width="7" height="15" rx="1.6"/>',
  'library-fill': '<rect fill="currentColor" stroke="none" x="3" y="4" width="7.8" height="16" rx="2"/><rect fill="currentColor" stroke="none" x="13.2" y="4" width="7.8" height="16" rx="2"/>',
  'updates': '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3.2 2"/>',
  'updates-fill': '<path fill="currentColor" stroke="none" fill-rule="evenodd" clip-rule="evenodd" d="M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19Zm.8 4.75a.8.8 0 0 0-1.6 0V12c0 .27.14.52.36.67l3.2 2.1a.8.8 0 1 0 .88-1.34L12.8 11.57V7.25Z"/>',
  'compass': '<circle cx="12" cy="12" r="9"/><polygon points="15.8 8.2 13.8 13.8 8.2 15.8 10.2 10.2 15.8 8.2"/>',
  'compass-fill': '<path fill="currentColor" stroke="none" fill-rule="evenodd" clip-rule="evenodd" d="M12 2.25a9.75 9.75 0 1 0 0 19.5 9.75 9.75 0 0 0 0-19.5Zm4.45 5.3a.75.75 0 0 1 .16.82l-2.3 5.75a.75.75 0 0 1-.42.42l-5.75 2.3a.75.75 0 0 1-.98-.98l2.3-5.75a.75.75 0 0 1 .42-.42l5.75-2.3a.75.75 0 0 1 .82.16ZM12 10.8a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4Z"/>',
  'settings': '<circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/>',
  'settings-fill': '<circle cx="12" cy="12" r="3.4" fill="currentColor" stroke="none"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" stroke-width="2.1"/>',

  // 通用操作
  'book-open': '<path d="M2.5 6.2A2.2 2.2 0 0 1 4.7 4H9c1.66 0 3 1.15 3 2.7V19.5c0-1.1-1.15-2-2.6-2H4.5a2 2 0 0 1-2-2V6.2Z"/><path d="M21.5 6.2A2.2 2.2 0 0 0 19.3 4H15c-1.66 0-3 1.15-3 2.7V19.5c0-1.1 1.15-2 2.6-2h4.9a2 2 0 0 0 2-2V6.2Z"/>',
  'search': '<circle cx="10.8" cy="10.8" r="6.8"/><path d="M16 16l4.5 4.5"/>',
  'chevron-left': '<path d="M15 5.5 8.5 12 15 18.5"/>',
  'chevron-right': '<path d="M9 5.5 15.5 12 9 18.5"/>',
  'chevron-down': '<path d="M5.5 9 12 15.5 18.5 9"/>',
  'close': '<path d="M6.5 6.5 17.5 17.5M17.5 6.5 6.5 17.5"/>',
  'plus': '<path d="M12 5v14M5 12h14"/>',
  'check': '<path d="M5 12.5 9.6 17 19 7.5"/>',
  'check-circle': '<circle cx="12" cy="12" r="9"/><path d="M8.5 12.2 11 14.7 15.8 9.6"/>',
  'more': '<circle cx="5.5" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="18.5" cy="12" r="1.4" fill="currentColor" stroke="none"/>',
  'sliders': '<path d="M4 7h16M4 17h16M9 4.5v5M15 14.5v5"/>',
  'grid': '<rect x="3.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.6"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.6"/>',
  'list': '<path d="M8.5 6.5h12M8.5 12h12M8.5 17.5h12"/><circle cx="4.5" cy="6.5" r="1.1" fill="currentColor" stroke="none"/><circle cx="4.5" cy="12" r="1.1" fill="currentColor" stroke="none"/><circle cx="4.5" cy="17.5" r="1.1" fill="currentColor" stroke="none"/>',
  'trash': '<path d="M4.5 7h15M9.5 4h5M7 7l.8 12.2A1.8 1.8 0 0 0 9.6 21h4.8a1.8 1.8 0 0 0 1.8-1.8L17 7M10 11v6M14 11v6"/>',
  'restore': '<path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3L4 9.5"/><path d="M4 4.5v5h5"/>',
  'refresh': '<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3L20 9.5"/><path d="M20 4.5v5h-5"/>',
  'upload': '<path d="M12 15.5V4.5M7.8 8.7 12 4.5l4.2 4.2"/><path d="M4.5 18.5h15"/>',
  'download': '<path d="M12 4v11.5M7.8 11.8 12 16l4.2-4.2"/><path d="M4.5 18.5h15"/>',
  'folder': '<path d="M3.5 7.5A2 2 0 0 1 5.5 5.5h4.1c.6 0 1.16.28 1.52.76l1.1 1.48c.36.48.92.76 1.52.76h4.76a2 2 0 0 1 2 2v6.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-9.5Z"/>',
  'heart': '<path d="M12 20s-7.5-4.7-7.5-10.2A4.3 4.3 0 0 1 12 6.8a4.3 4.3 0 0 1 7.5 3C19.5 15.3 12 20 12 20Z"/>',
  'heart-fill': '<path fill="currentColor" stroke="none" d="M12 20.6S4 15.6 4 9.7A4.9 4.9 0 0 1 12 6.1a4.9 4.9 0 0 1 8 3.6c0 5.9-8 10.9-8 10.9Z"/>',
  'swap': '<path d="M7 7h12M15.5 3.8 19 7l-3.5 3.2M17 17H5M8.5 13.8 5 17l3.5 3.2"/>',

  // 阅读器与翻译
  'bookmark': '<path d="M6.5 4.8A1.8 1.8 0 0 1 8.3 3h7.4a1.8 1.8 0 0 1 1.8 1.8V20.5L12 16.7l-5.5 3.8V4.8Z"/>',
  'bookmark-fill': '<path fill="currentColor" stroke="none" d="M8.3 2.25A2.55 2.55 0 0 0 5.75 4.8V20.5a.75.75 0 0 0 1.18.62L12 17.6l5.07 3.52a.75.75 0 0 0 1.18-.62V4.8a2.55 2.55 0 0 0-2.55-2.55H8.3Z"/>',
  'aa': '<path d="M3.5 18 7.6 6.5h.8L12.5 18M4.8 14.5h6.4"/><path d="M15.2 13.2c.4-.9 1.3-1.4 2.4-1.4 1.5 0 2.5.8 2.5 2.2v4"/><path d="M20.1 15.2c-.6-.2-1.3-.3-2-.3-1.6 0-2.8.6-2.8 1.7 0 1 .9 1.6 2 1.6 1.3 0 2.4-.7 2.8-1.7"/>',
  'translate': '<path d="M4 6h10M9 4v2m-3.5 0c.6 3.5 2.6 6.4 5.5 8.2M12.2 6c-.8 3.6-3.1 6.5-6.7 8.4"/><path d="M13.5 19.5 17 10.5l3.5 9M14.7 16.5h4.6"/>',
  'sparkles': '<path d="M12 3.5 13.6 8.4 18.5 10 13.6 11.6 12 16.5 10.4 11.6 5.5 10 10.4 8.4 12 3.5Z"/><path d="M18.5 15.5 19.2 17.8 21.5 18.5 19.2 19.2 18.5 21.5 17.8 19.2 15.5 18.5 17.8 17.8 18.5 15.5Z"/>',
  'sun': '<circle cx="12" cy="12" r="4"/><path d="M12 2.8v2.2M12 19v2.2M2.8 12H5M19 12h2.2M5.5 5.5l1.6 1.6M16.9 16.9l1.6 1.6M18.5 5.5l-1.6 1.6M7.1 16.9l-1.6 1.6"/>',
  'moon': '<path d="M19.6 14.8A7.8 7.8 0 0 1 9.2 4.4a8 8 0 1 0 10.4 10.4Z"/>',
  'page-single': '<rect x="6" y="3.5" width="12" height="17" rx="2"/>',
  'page-spread': '<rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="M12 4.5v15"/>',
  'page-strip': '<rect x="6" y="3" width="12" height="7" rx="1.6"/><rect x="6" y="13" width="12" height="8" rx="1.6"/>',
  'crop': '<path d="M7 3v14h14M3 7h14v14"/>',
  'zoom-in': '<circle cx="10.8" cy="10.8" r="6.5"/><path d="M15.8 15.8 20.2 20.2M8.2 10.8h5.2M10.8 8.2v5.2"/>',
  'zoom-out': '<circle cx="10.8" cy="10.8" r="6.5"/><path d="M15.8 15.8 20.2 20.2M8.2 10.8h5.2"/>',
  'edit': '<path d="M4.5 19.5h4l10.2-10.2a2.1 2.1 0 0 0-3-3L5.5 16.5l-1 3Z"/>',
  'lock': '<rect x="5" y="10.5" width="14" height="10" rx="2.2"/><path d="M8.5 10.5V7.5a3.5 3.5 0 0 1 7 0v3"/>',
  'unlock': '<rect x="5" y="10.5" width="14" height="10" rx="2.2"/><path d="M8.5 10.5V7.5a3.5 3.5 0 0 1 6.7-1.4"/>',
  'shield-alert': '<path d="M12 3 5 6v5.5c0 4.6 3 8.1 7 9.5 4-1.4 7-4.9 7-9.5V6l-7-3Z"/><path d="M12 8.5v4.2"/><circle cx="12" cy="15.8" r="0.9" fill="currentColor" stroke="none"/>',
  'globe': '<circle cx="12" cy="12" r="9"/><path d="M3.5 12h17M12 3c2.8 2.6 4.2 5.6 4.2 9s-1.4 6.4-4.2 9c-2.8-2.6-4.2-5.6-4.2-9S9.2 5.6 12 3Z"/>',
  'server': '<rect x="3.5" y="4.5" width="17" height="6" rx="1.6"/><rect x="3.5" y="13.5" width="17" height="6" rx="1.6"/><circle cx="7" cy="7.5" r="0.9" fill="currentColor" stroke="none"/><circle cx="7" cy="16.5" r="0.9" fill="currentColor" stroke="none"/>',
  'code': '<path d="M8.5 8 4 12l4.5 4M15.5 8 20 12l-4.5 4M13.5 5.5l-3 13"/>',
  'pause': '<rect x="6.5" y="5" width="3.8" height="14" rx="1.2"/><rect x="13.7" y="5" width="3.8" height="14" rx="1.2"/>',
  'play': '<polygon points="7.5 5 19 12 7.5 19 7.5 5" fill="currentColor"/>',
  'alert': '<path d="M10.4 4.3a1.85 1.85 0 0 1 3.2 0l7.3 12.8a1.85 1.85 0 0 1-1.6 2.77H4.7a1.85 1.85 0 0 1-1.6-2.77l7.3-12.8Z"/><path d="M12 9.5v4.3"/><circle cx="12" cy="16.8" r="0.9" fill="currentColor" stroke="none"/>',
  'info': '<circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><circle cx="12" cy="8" r="0.9" fill="currentColor" stroke="none"/>',
  'share': '<path d="M12 15V4.5M8.5 8 12 4.5 15.5 8"/><path d="M5 12.5v5.5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5.5"/>',
  'glossary': '<path d="M5 4.5h11a2 2 0 0 1 2 2v13H7a2 2 0 0 0-2 2v-17Z"/><path d="M5 19.5a2 2 0 0 1 2-2h11M9 9h5M9 12.5h4"/>',
  'users': '<circle cx="9.2" cy="8.5" r="3.2"/><path d="M3.5 19c.4-3.1 2.7-4.8 5.7-4.8s5.3 1.7 5.7 4.8"/><circle cx="16.5" cy="9.5" r="2.4"/><path d="M16.5 14.3c2.1.2 3.7 1.6 4 4.2"/>',
  'eye': '<path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z"/><circle cx="12" cy="12" r="2.8"/>',
  'eye-off': '<path d="M3 3l18 18"/><path d="M10.6 6.2A9.7 9.7 0 0 1 12 6c6 0 9.5 6 9.5 6a16.5 16.5 0 0 1-3.3 3.9"/><path d="M14.2 14.2a2.8 2.8 0 0 1-4.4-3.4"/><path d="M6.3 7.6A16.5 16.5 0 0 0 2.5 12s3.5 6 9.5 6a9.6 9.6 0 0 0 3.7-.7"/>',
};

export function iconHtml(name, cls = '') {
  const path = ICONS[name] || ICONS.info;
  return `<span class="icon ${cls}" aria-hidden="true"><svg viewBox="0 0 24 24">${path}</svg></span>`;
}
