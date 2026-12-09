// Applies the saved theme before first paint (ui/theme.ts keeps the same key and colours) and starts the two reads every screen but first run needs (/setup has no session: both would answer 401); the board's CSP allows scripts from itself only.
// ignore: no storage: the default theme applies
try{var t=localStorage.getItem("aidenhq.theme");if(t==="light"||t==="dark"){document.documentElement.dataset.theme=t;document.querySelectorAll('meta[name="theme-color"]').forEach(function(m){m.content=t==="dark"?"#000000":"#f6f5f2"})}}catch(e){}
if(location.pathname!=="/setup"){["/api/session","/api/board"].forEach(function(h){var l=document.createElement("link");l.rel="preload";l.href=h;l.as="fetch";l.crossOrigin="";document.head.appendChild(l)})}
