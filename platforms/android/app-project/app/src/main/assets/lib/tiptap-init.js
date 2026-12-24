// Initialize real Tiptap and expose as TiptapBundle
// This wraps the UMD bundle to capture exports

(function() {
  // Create a mock module system to capture UMD exports
  const mockExports = {};
  const mockModule = { exports: mockExports };
  
  // Store original define/module if any
  const origDefine = window.define;
  const origModule = window.module;
  const origExports = window.exports;
  
  // Set up capture
  window.module = mockModule;
  window.exports = mockExports;
  
  // After scripts load, capture the exports
  window.addEventListener('load', function() {
    // Restore originals
    window.define = origDefine;
    window.module = origModule;
    window.exports = origExports;
    
    // Check if we captured Tiptap
    if (mockExports.Editor) {
      window.TiptapReal = mockExports;
      console.log('Real Tiptap captured:', Object.keys(mockExports).slice(0, 10));
    } else {
      console.log('Tiptap exports not captured, available keys:', Object.keys(mockExports).slice(0, 10));
    }
  });
})();
