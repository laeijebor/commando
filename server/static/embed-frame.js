// Injected into an artifact page a chat reply shows inline (src/chat/EmbedFrame.tsx,
// `?chat-embed=1`). The page runs in a sandboxed frame, so keys typed inside it never
// reach Commando: this relays Esc in the canvas frame message shape, so a maximised
// mock-up restores. A page that handles Esc itself (preventDefault) keeps it.
// It also answers inline review's hit test: the text of the element under a comment
// pin (a point as fractions of the viewport), so the comment can say what it is near.
(function () {
  window.addEventListener('keydown', function (event) {
    if (event.key !== 'Escape' || event.defaultPrevented) return
    window.parent.postMessage({ source: 'commando-canvas-frame', frameId: 'chat-embed', type: 'escape' }, '*')
  })
  var LABELLED = 'button, a, label, summary, option, h1, h2, h3, h4, h5, h6, th, li, [role="button"], [role="tab"], [aria-label]'
  window.addEventListener('message', function (event) {
    var data = event.data
    if (event.source !== window.parent || !data || data.source !== 'commando-chat' || data.type !== 'hit-test') return
    if (typeof data.requestId !== 'string' || !isFinite(data.x) || !isFinite(data.y)) return
    var element = document.elementFromPoint(data.x * window.innerWidth, data.y * window.innerHeight)
    // The control or heading the point is in, else the element itself; long text is a section, not a label.
    var candidates = element ? [element.closest(LABELLED), element] : []
    var text = ''
    for (var i = 0; i < candidates.length && !text; i++) {
      var candidate = candidates[i]
      var value = candidate ? String(candidate.getAttribute('aria-label') || candidate.innerText || candidate.textContent || '').replace(/\s+/g, ' ').trim() : ''
      if (value.length <= 60) text = value
    }
    window.parent.postMessage({ source: 'commando-canvas-frame', frameId: 'chat-embed', type: 'hit', requestId: data.requestId, text: text }, '*')
  })
})()
