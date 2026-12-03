// All actions are relative to the auth directory, including deployments
// under a reverse-proxy subpath. Secrets stay out of URLs and third-party QR APIs.
export function authPage(
  kind: "setup" | "login" | "authenticator",
  factor = false,
) {
  const title = {
    setup: "Set up Codex Web",
    login: "Sign in to Codex Web",
    authenticator: "Enable authenticator",
  }[kind];
  const fields =
    kind === "authenticator"
      ? '<label>Current password<input type="password" name="password" autocomplete="current-password" required></label>'
      : (kind === "setup"
          ? '<label>Setup code<input name="code" autocomplete="off" required></label>'
          : "") +
        '<label>Username<input name="username" autocomplete="username" required></label>' +
        (kind === "setup"
          ? '<label>Password (at least 12 characters)<input type="password" name="password" autocomplete="new-password" minlength="12" required></label>'
          : '<label>Password<input type="password" name="password" autocomplete="current-password" required></label>') +
        (factor
          ? '<label>Authenticator or recovery code<input name="otp" autocomplete="one-time-code" required></label>'
          : "");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
 <title>${title} · Codex Web</title><style>
 body{font:16px system-ui;background:#f5f5f3;color:#20201e;display:grid;place-items:center;min-height:95vh}
 main{background:white;padding:2rem;border-radius:16px;width:min(380px,calc(100vw - 5rem))}
 h1{font-size:1.5rem}label{display:block;margin:1rem 0}input{box-sizing:border-box;width:100%;padding:.7rem;font:inherit}
 button{padding:.7rem 1rem;font:inherit}code{overflow-wrap:anywhere}img{display:block;max-width:100%}#error{color:#a20}
 </style></head><body><main><h1>${title}</h1>
 <form>${fields}<button>Continue</button></form>
 <section hidden><p>Scan the QR code or enter the key in your authenticator app.</p>
 <img alt="Authenticator QR code"><code></code>
 <form><label>Verification code<input name="code" inputmode="numeric" autocomplete="one-time-code" required></label><button>Enable</button></form></section>
 <p id="error" role="alert"></p><div hidden><p>Authenticator enabled. Save these single-use recovery codes now. Each replaces the app code for one login.</p><pre></pre><a href="../">Return to Codex Web</a></div>
 </main><script>
 const [first,confirmCode]=document.forms;
 const message=document.getElementById("error");
 for(const form of document.forms) form.onsubmit=async event=>{
   event.preventDefault();
   const button=form.querySelector("button");
   button.disabled=true;
   message.textContent="";
   try{
     const data=Object.fromEntries(new FormData(form));
     data.action=form===first?"begin":"confirm";
     const response=await fetch(location.pathname,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(data)});
     if(!response.ok)throw Error(response.status===429?"Too many attempts. Try again later.":"Check your entries or reload to start again.");
     const result=await response.json();
     form.reset();
     if(result.qr){
       first.hidden=true;
       document.querySelector("img").src=result.qr;
       document.querySelector("code").textContent=result.secret;
       document.querySelector("section").hidden=false;
     }else if(result.recovery){
       document.querySelector("section").remove();
       document.querySelector("pre").textContent=result.recovery.join("\\n");
       document.querySelector("div").hidden=false;
     }else location.replace("../");
   }catch(error){message.textContent=error.message}
   finally{button.disabled=false}
 };
 </script></body></html>`;
}
