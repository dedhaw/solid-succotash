import json
src=open("project/Selected.dc.html").read()
head=src.split("</helmet>")[0]+"</helmet>\n"; tail="</x-dc>"+src.split("</x-dc>")[1]
def ico(d,size=15,color="currentColor",sw=1.6):
    return f'<svg width="{size}" height="{size}" viewBox="0 0 24 24" fill="none" stroke="{color}" stroke-width="{sw}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">{d}</svg>'
I=dict(
 back='<path d="M19 12H5M11 6l-6 6 6 6"/>',
 machine='<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
 user='<circle cx="12" cy="8" r="4"/><path d="M4 20c1.5-3.5 4.5-5 8-5s6.5 1.5 8 5"/>',
 term='<path d="m5 8 4 4-4 4M12 16h7"/>',
 branch='<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="8" r="2"/><path d="M6 7v10M18 10c0 4-6 3-6 7"/>',
 bell='<path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20a2 2 0 0 0 4 0"/>',
 window='<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 9h18"/>',
 chip='<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/>',
 relay='<circle cx="5" cy="12" r="2"/><circle cx="19" cy="12" r="2"/><path d="M7 12h10M14 8l4 4-4 4"/>',
 phone='<rect x="7" y="3" width="10" height="18" rx="2"/><path d="M11 18h2"/>',
 gear='<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1"/>',
 plus='<path d="M12 5v14M5 12h14"/>',
 out='<path d="M10 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4M15 8l4 4-4 4M19 12H9"/>',
 key='<circle cx="8" cy="15" r="4"/><path d="m11 12 9-9M16 7l3 3"/>',
 sliders='<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>',
 bellt='<path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20a2 2 0 0 0 4 0"/>',
)
NAV=[("Account","user"),("Machines","machine"),("Agent accounts","key"),("Terminal settings","term"),("Notifications","bell"),("Windows","window"),("Local models","chip"),("Relay","relay"),("Connection","phone"),("Advanced","sliders")]
G="font-family: 'Geist', system-ui, sans-serif"
def btn(label,primary=False,danger=False):
    if primary: st="background: #ecdcbd; color: #2a2212; font-weight: 600"
    else: st=f"background: #24221f; color: {'#f0786a' if danger else '#f1ece3'}; font-weight: 500"
    return f'<button type="button" class="tap" style="flex: none; height: 30px; padding: 0 14px; border: 0; border-radius: 999px; {st}; font-size: 12.5px; {G}">{label}</button>'
def toggle(on):
    return (f'<span role="switch" aria-checked="{"true" if on else "false"}" class="tap" style="position: relative; flex: none; width: 36px; height: 22px; border-radius: 999px; background: {"#ecdcbd" if on else "#2f2c28"}">'
            f'<span style="position: absolute; top: 3px; left: {"17px" if on else "3px"}; width: 16px; height: 16px; border-radius: 50%; background: {"#2a2212" if on else "#918979"}"></span></span>')
def seg(opts,active):
    return '<div style="display: flex; flex: none; gap: 2px; padding: 3px; border-radius: 999px; background: #0c0b0a">'+"".join(
        f'<span class="tap" style="height: 24px; padding: 0 12px; border-radius: 999px; line-height: 24px; font-size: 12px; {"background: #2f2c28; color: #f1ece3" if i==active else "color: #918979"}">{o}</span>' for i,o in enumerate(opts))+'</div>'
def dot(c): return f'<span style="width: 7px; height: 7px; flex: none; border-radius: 50%; background: {c}"></span>'
def row(title,sub,right,left="",last=False):
    return (f'<div style="display: flex; align-items: center; gap: 12px; min-height: 56px; padding: 8px 16px; box-sizing: border-box; {"" if last else "border-bottom: 1px solid #24221f"}">{left}'
            f'<div style="display: flex; flex-direction: column; gap: 1px; flex: 1; min-width: 0"><span style="color: #f1ece3; font-weight: 500">{title}</span>{f"""<span style="color: #918979; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis">{sub}</span>""" if sub else ""}</div>{right}</div>')
def card(rows): return f'<div style="display: flex; flex-direction: column; border-radius: 14px; background: #1b1917; overflow: hidden">{"".join(rows)}</div>'
def label(t): return f'<div style="padding: 0 4px; color: #918979; font-size: 11px; font-weight: 600; letter-spacing: 0.08em">{t}</div>'
def mono(t): return f'<span style="font: 11.5px \'Geist Mono\', ui-monospace, monospace">{t}</span>'
def badge(l,c): return f'<span style="display: grid; place-items: center; width: 30px; height: 30px; flex: none; border-radius: 9px; background: #24221f; color: {c}; font: 600 12px \'Geist Mono\', ui-monospace, monospace">{l}</span>'
def status(t,c): return f'<span style="display: flex; align-items: center; gap: 7px; flex: none; color: #aea698; font-size: 12px">{dot(c)}{t}</span>'
def AVATAR(size,fs): return f'<span style="display: grid; place-items: center; width: {size}px; height: {size}px; flex: none; border-radius: 50%; background: #ecdcbd; color: #2a2212; font-weight: 600; font-size: {fs}px">AR</span>'
AGENTS=card([row("Claude Code","Signed in",status("Connected","#8fcf9b"),dot("#ffb3c1")),
             row("Codex","Signed in",status("Connected","#8fcf9b"),dot("#8fcf9b")),
             row("opencode","Not signed in",btn("Sign in"),dot("#6f685c"),True)])
PAGES={
 "Machines":("Where your agents and terminals run.",[
   card([row("This Mac","Built in · "+mono("localhost"),status("Connected","#8fcf9b"),badge("M","#ecdcbd")),
         row("devbox",mono("devbox.tailnet.ts.net:7420"),status("Offline","#6f685c")+btn("Connect"),badge("D","#7fb7c9"),True)]),
   f'<div style="display: flex">{btn("Add machine",True)}</div>']),
 "Agent accounts":("Sign in once; every worktree uses it.",[
   card([row("Claude Code","Signed in",btn("Sign out"),dot("#ffb3c1")),
         row("Codex","Signed in",btn("Sign out"),dot("#8fcf9b")),
         row("opencode","Not signed in",btn("Sign in",True),dot("#6f685c")),
         row("Antigravity","Not installed",btn("Install"),dot("#6f685c"),True)]),
   label("DEFAULT AGENT"),
   card([row("New workspaces start with","",seg(["Claude Code","Codex","opencode"],0),"",True)])]),
 "Account":("Your Workspace account.",[
   card([row("Signed out","Sign in to use your account on this machine.",btn("Sign in",True),
        f'<span style="display: grid; place-items: center; width: 36px; height: 36px; flex: none; border-radius: 50%; background: #24221f; color: #918979">{ico(I["user"],17)}</span>',True)]),
   label("CONNECTED AGENT ACCOUNTS"), AGENTS]),
 "Account ":("Your Workspace account.",[
   card([row("Alex Rivera","alex@example.com",btn("Sign out"),AVATAR(36,13)),
         row("Plan","Team",btn("Manage"),"",True)]),
   label("CONNECTED AGENT ACCOUNTS"), AGENTS]),
 "Terminal settings":("Terminals and what a new workspace opens with.",[
   label("START VIEW"),
   card([row("New workspaces open with","Pick the terminal if you would rather drive agents from the command line.",seg(["Agent","Terminal"],0),"",True)]),
   label("TERMINAL"),
   card([row("Shell",mono("/bin/zsh"),btn("Change")),
         row("Font size","",seg(["12","13","14"],1)),
         row("Keep terminals running when their tab closes","",toggle(True),"",True)]),
   label("TERMINAL AGENTS"),
   card([row("Claude Code",mono("feat/checkout-totals")+" · running",btn("Show")+btn("Stop",danger=True),dot("#ffb3c1")),
         row("Codex",mono("fix/login-redirect")+" · needs you",btn("Show")+btn("Stop",danger=True),dot("#d0a868"),True)])]),
 "Advanced":("Each workspace is a git worktree on disk.",[
   label("WORKTREES"),
   card([row("main",mono("~/code/storefront"),status("Your checkout","#6f685c"),ico(I["branch"],15,"#918979")),
         row("feat/checkout-totals",mono("~/code/storefront-worktrees/checkout-totals"),btn("Reveal")+btn("Remove",danger=True),ico(I["branch"],15,"#918979")),
         row("fix/login-redirect",mono("~/code/storefront-worktrees/login-redirect"),btn("Reveal")+btn("Remove",danger=True),ico(I["branch"],15,"#918979")),
         row("chore/upgrade-deps",mono("~/code/storefront-worktrees/upgrade-deps"),btn("Reveal")+btn("Remove",danger=True),ico(I["branch"],15,"#918979"),True)]),
   label("NEW WORKTREES"),
   card([row("Folder",mono("~/code/storefront-worktrees"),btn("Change")),
         row("Delete the folder when a workspace closes","",toggle(True),"",True)])]),
 "Notifications":("When an agent finishes or needs you.",[
   card([row("System notifications","",toggle(True)),
         row("In-app toasts","",toggle(True)),
         row("Sound","",toggle(False),"",True)]),
   label("TERMINALS"),
   card([row("Notify when a command exits","",seg(["Never","On failure","Always"],1),"",True)]),
   f'<div style="display: flex">{btn("Send test notification")}</div>']),
}
def nav(active):
    out=""
    for name,ic in NAV:
        on=name==active
        out+=(f'<div class="row" style="display: flex; align-items: center; gap: 10px; height: 34px; padding: 0 10px; border-radius: 10px; {"background: #24221f; color: #f1ece3" if on else "color: #aea698"}">'
              f'{ico(I[ic],15,"#ecdcbd" if on else "#918979")}<span style="font-weight: {500 if on else 400}">{name}</span></div>')
    return out
def page(active,signed=False,menu=False):
    desc,blocks=PAGES[active]; active=active.strip()
    fb="display: grid; place-items: center; width: 36px; height: 36px; padding: 0; border: 0; border-radius: 50%; color: #f1ece3"
    acct=(f'<button type="button" aria-label="Account" aria-expanded="{"true" if menu else "false"}" class="tap" style="{fb}; background: #ecdcbd; color: #2a2212; font: 600 13px \'Geist\', system-ui, sans-serif">AR</button>' if signed
          else f'<button type="button" aria-label="Account" class="tap" style="{fb}; background: #24221f">{ico(I["user"],16)}</button>')
    def mi(ic,t,c="#f1ece3"): return f'<div class="row" style="display: flex; align-items: center; gap: 10px; height: 32px; padding: 0 10px; border-radius: 8px; color: {c}">{ico(I[ic],14,"#918979" if c=="#f1ece3" else c)}<span>{t}</span></div>'
    pop=(f'''<div role="menu" style="position: absolute; left: 26px; bottom: 76px; display: flex; flex-direction: column; gap: 2px; width: 244px; box-sizing: border-box; padding: 6px; border: 1px solid #2a2724; border-radius: 14px; background: #1b1917; box-shadow: 0 16px 40px rgba(0, 0, 0, 0.5)">
<div style="display: flex; align-items: center; gap: 10px; padding: 8px 10px 10px">{AVATAR(32,12)}<div style="display: flex; flex-direction: column; min-width: 0"><span style="font-weight: 500">Alex Rivera</span><span style="color: #918979; font-size: 12px">alex@example.com</span></div></div>
<div style="height: 1px; margin: 0 4px 4px; background: #2a2724"></div>
{mi("user","Account details")}{mi("key","Agent accounts")}{mi("gear","Settings")}
<div style="height: 1px; margin: 4px; background: #2a2724"></div>
{mi("out","Sign out","#f0786a")}
</div>''' if menu else "")
    side=f'''<div style="position: absolute; left: 16px; top: 48px; bottom: 16px; display: flex; flex-direction: column; width: 264px; box-sizing: border-box; border-radius: 25px; background: #080706; box-shadow: inset 0 2px 5px rgba(5, 4, 3, 0.9), inset 0 -1px 0 rgba(241, 236, 227, 0.07); overflow: hidden">
<div style="display: flex; flex-direction: column; gap: 3px; flex: 1; padding: 14px 10px">
<a href="Selected.dc.html" class="row" style="display: flex; align-items: center; gap: 10px; height: 34px; margin-bottom: 10px; padding: 0 10px; border-radius: 10px; color: #f1ece3; font-weight: 500; text-decoration: none">{ico(I["back"],15,"#aea698")}<span style="flex: 1">Back</span><span style="color: #6f685c; font: 11px 'Geist Mono', ui-monospace, monospace">esc</span></a>
<div style="padding: 2px 10px 8px; color: #918979; font-size: 11px; font-weight: 600; letter-spacing: 0.08em">SETTINGS</div>
{nav(active)}
</div>
<div style="display: flex; align-items: center; justify-content: space-between; padding: 14px">
{acct}
<button type="button" aria-label="Settings" aria-pressed="true" class="tap" style="{fb}; background: #ecdcbd; color: #2a2212">{ico(I["gear"],16)}</button>
</div>
</div>'''
    main=f'''<div style="display: flex; flex-direction: column; gap: 14px; width: 620px; margin: 0 auto; padding: 44px 0 32px">
<div style="display: flex; flex-direction: column; gap: 4px; padding: 0 4px 8px"><h1 style="margin: 0; font-size: 20px; font-weight: 600; letter-spacing: -0.01em">{active}</h1><span style="color: #918979">{desc}</span></div>
{"".join(blocks)}
</div>'''
    body=f'''<div style="position: relative; display: flex; flex-direction: column; width: 1280px; height: 800px; box-sizing: border-box; overflow: hidden; background: #0c0b0a; color: #f1ece3; font-family: 'Geist', system-ui, sans-serif; font-size: 13px; line-height: 1.45">
<div style="position: relative; display: flex; align-items: center; height: 40px; flex: none; padding: 0 14px">
<div style="display: flex; gap: 8px"><span style="width: 12px; height: 12px; border-radius: 50%; background: #3d3934"></span><span style="width: 12px; height: 12px; border-radius: 50%; background: #3d3934"></span><span style="width: 12px; height: 12px; border-radius: 50%; background: #3d3934"></span></div>
<div style="position: absolute; left: 0; right: 0; display: flex; justify-content: center; color: #aea698; font-weight: 500; font-size: 12.5px">Settings</div>
</div>
<div style="display: flex; flex: 1; min-height: 0; padding: 0 8px 8px">
{side}
<div style="display: flex; flex: 1; min-width: 0; box-sizing: border-box; padding: 0 0 0 280px; border-radius: 18px; background: #131211; overflow: hidden">
<div style="flex: 1; min-width: 0; overflow: hidden">{main}</div>
</div>
</div>
{pop}
</div>
'''
    return body
FILES=[("Account","SetAccount","Account, signed out",{}),("Account ","SetAccountIn","Account, signed in",{"signed":True}),("Machines","SetAccountMenu","Account menu",{"signed":True,"menu":True}),
 ("Machines","SetMachines","Machines",{}),("Agent accounts","SetAccounts","Agent accounts",{}),("Terminal settings","SetTerminal","Terminal settings",{}),("Notifications","SetNotifications","Notifications",{}),("Advanced","SetAdvanced","Advanced",{})]
d=json.load(open("../solo/project/canvas.json")); B=d["boards"]
d["pages"]=[{"id":"workspace","name":"Workspace"},{"id":"settings","name":"Settings"}]
for k in list(B):
    if k.startswith("Set"): del B[k]
for i,(name,f,t,kw) in enumerate(FILES):
    b=page(name,**kw); out=head+b+tail
    out=out.replace("<title>Repo selected</title>",f"<title>Settings: {t}</title>")
    assert f"<title>Settings: {t}</title>" in out
    open(f"project/{f}.dc.html","w").write(out)
    B[f+".dc.html"]={"x":1360*(i%4),"y":920*(i//4),"w":1280,"h":800,"title":"Settings: "+t,"page":"settings","is_interactive":True}
    print(f,len(out),b.count("<div")-b.count("</div>"),b.count("<span")-b.count("</span>"),b.count("<button")-b.count("</button>"))
d["order"]=list(B); json.dump(d,open("../solo/project/canvas.json","w"),indent=1)
