/**
 * nav.js — Renders the shared top nav and highlights the active page.
 */

const PAGES = [
  { label: 'Status',      path: 'index'  },
  { label: 'Preferences', path: 'prefs'  },
  { label: 'Search',      path: 'search' },
]

/**
 * Inject the nav bar into #nav-placeholder.
 * @param {'index'|'prefs'|'search'} activePage
 */
export function renderNav (activePage) {
  const el = document.getElementById('nav-placeholder')
  if (!el) return

  const links = PAGES.map(p => {
    const active = p.path === activePage ? ' class="active"' : ''
    const href = `/apps/${freezrMeta.appName}/${p.path}`
    return `<a href="${href}"${active}>${p.label}</a>`
  }).join('')

  const logoSrc = 'static/logo.png'

  el.innerHTML = `
    <nav class="ec-nav">
      <a class="ec-nav-brand" href="/apps/${freezrMeta.appName}/index">
        <img class="ec-nav-logo" src="${logoSrc}" alt="">
        <span>Email Cabinet</span>
      </a>
      ${links}
    </nav>`
}