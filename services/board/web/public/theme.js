// Applies the saved theme before first paint (ui/theme.ts keeps the same key and colours); the board's CSP allows scripts from itself only.
// ignore: no storage: the default theme applies
try{var t=localStorage.getItem("aidenhq.theme");if(t==="light"||t==="dark"){document.documentElement.dataset.theme=t;document.querySelectorAll('meta[name="theme-color"]').forEach(function(m){m.content=t==="dark"?"#000000":"#f6f5f2"})}}catch(e){}
