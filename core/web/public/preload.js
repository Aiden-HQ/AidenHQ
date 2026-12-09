// Starts the two requests every screen needs while the app's code downloads (main.tsx picks them up). First run (/setup) has no
// session yet, so it preloads nothing: both would answer 401. The board's CSP allows scripts from itself only, hence a file.
if(location.pathname!=="/setup"){["/api/session","/api/board"].forEach(function(h){var l=document.createElement("link");l.rel="preload";l.href=h;l.as="fetch";l.crossOrigin="";document.head.appendChild(l)})}
