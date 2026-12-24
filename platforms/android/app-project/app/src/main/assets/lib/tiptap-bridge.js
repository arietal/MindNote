// Bridge to expose real Tiptap as TiptapBundle
// Load after tiptap-core.umd.js

(function() {
  // Wait for Tiptap UMD to load
  if (typeof window.tiptap === 'undefined') {
    console.warn('Real Tiptap not loaded, using stub');
    return;
  }
  
  // The UMD bundle exports to window.tiptap or similar
  // Check what's available
  console.log('Tiptap globals:', Object.keys(window).filter(k => k.toLowerCase().includes('tiptap') || k.toLowerCase().includes('prosemirror')));
})();
