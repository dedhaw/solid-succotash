import re,os
h=open("project/Selected.dc.html").read()
head=h.split("</helmet>")[0]+"</helmet>\n"
tail="</x-dc>"+h.split("</x-dc>")[1]
acct=re.search(r'<button type="button" aria-label="Account".*?</button>',h,re.S).group(0)
sett=re.search(r'<button type="button" aria-label="Settings".*?</button>',h,re.S).group(0)
MONO="font-family: 'Geist Mono', ui-monospace, monospace"
def ico(d,size=15,color="currentColor",sw=1.6):
    return f'<svg width="{size}" height="{size}" viewBox="0 0 24 24" fill="none" stroke="{color}" stroke-width="{sw}" stroke-linecap="round" stroke-linejoin="round" style="flex: none">{d}</svg>'
I=dict(
 home='<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V20h14V9.5"/>',
 branch='<circle cx="6" cy="5" r="2.5"/><circle cx="6" cy="19" r="2.5"/><circle cx="18" cy="7" r="2.5"/><path d="M6 7.5v9"/><path d="M18 9.5c0 4-6 3-12 7"/>',
 folder='<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.2l2 2.5h8.8A1.5 1.5 0 0 1 21 9v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18z"/>',
 circle='<circle cx="12" cy="12" r="8.5" stroke-dasharray="3 3.2"/>',
 plus='<path d="M12 5v14M5 12h14"/>',
 chev='<path d="m6 9 6 6 6-6"/>',
 clip='<path d="M20 11.5 12.2 19.3a5 5 0 0 1-7.1-7.1l8.2-8.2a3.4 3.4 0 0 1 4.8 4.8l-8.1 8.1a1.8 1.8 0 0 1-2.5-2.5l7.4-7.4"/>',
 up='<path d="M12 19V5M6 11l6-6 6 6"/>',
 x='<path d="M6 6l12 12M18 6 6 18"/>',
 diff='<circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M6 8.5V15a3 3 0 0 0 3 3h3"/><path d="M18 15.5V9a3 3 0 0 0-3-3h-3"/>',
 link='<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
 spark='<path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4"/>',
 repo='<path d="M12 5v14M5 12h14"/>',
)
def wt(name,sub,key,active=False,dot=None):
    bg="background: #24221f; color: #f1ece3" if active else "color: #aea698"
    d=f'<span style="width: 7px; height: 7px; flex: none; border-radius: 50%; background: {dot}"></span>' if dot else ''
    return (f'<div class="row" style="display: flex; align-items: flex-start; gap: 9px; padding: 8px 10px; border-radius: 10px; {bg}">'
      f'<span style="display: flex; padding-top: 2px; color: #918979">{ico(I["branch"],14)}</span>'
      f'<div style="display: flex; flex-direction: column; flex: 1; min-width: 0"><span style="{MONO}; font-size: 12.5px">{name}</span>'
      f'<span style="color: #918979; font-size: 11.5px">{sub}</span></div>'
      f'<span style="display: flex; align-items: center; gap: 8px; padding-top: 2px">{d}<span style="color: #918979; font-size: 11px">{key}</span></span></div>')
I["term"]='<path d="m5 8 4 4-4 4"/><path d="M12 17h7"/>'
I["globe"]='<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17"/><path d="M12 3.5c2.6 2.4 3.8 5.2 3.8 8.5s-1.200 6.100-3.800 8.500c-2.600-2.400-3.800-5.200-3.800-8.500s1.200-6.100 3.800-8.500z"/>'
def sec(label,aria):
    return (f'<div style="display: flex; align-items: center; justify-content: space-between; padding: 16px 2px 4px 10px"><span style="color: #918979; font-size: 11px; font-weight: 600; letter-spacing: 0.08em">{label}</span>'
      f'<button type="button" aria-label="{aria}" class="tap" style="display: grid; place-items: center; width: 26px; height: 26px; flex: none; padding: 0; border: 0; border-radius: 8px; background: none; color: #aea698">{ico(I["plus"],14)}</button></div>')
def item(icon,name,sub):
    on=os.environ.get("SEL","")==icon
    return (f'<div class="row" style="display: flex; align-items: center; gap: 9px; height: 32px; padding: 0 10px; border-radius: 10px; {"background: #24221f; color: #f1ece3" if on else "color: #aea698"}"><span style="display: flex; color: #918979">{ico(I[icon],14)}</span>'
      f'<span style="flex: 1; min-width: 0">{name}</span><span style="color: #918979; font-size: 11.5px">{sub}</span></div>')
WT=os.environ.get("WT","")
if WT:
    wtlist="\n".join([wt("main","your checkout","⌘1",WT=="main"),
      wt("feat/checkout-totals","Claude Code · working 2m","⌘2",WT=="feat","#ffb3c1"),
      wt("fix/login-redirect","Codex · needs you","⌘3",WT=="fix","#d0a868"),
      wt("chore/upgrade-deps","opencode · done","⌘4",WT=="chore","#6f685c")])
else:
    wtlist=wt("main","storefront · your checkout","⌘1",True)
side=f'''<div style="position: absolute; left: 16px; top: 48px; bottom: 16px; display: flex; flex-direction: column; width: 264px; box-sizing: border-box; border-radius: 25px; background: #080706; box-shadow: inset 0 2px 5px rgba(5, 4, 3, 0.9), inset 0 -1px 0 rgba(241, 236, 227, 0.07); overflow: hidden">
<div style="display: flex; flex-direction: column; gap: 3px; flex: 1; padding: 14px 10px">
<div style="padding: 2px 10px 8px; color: #918979; font-size: 11px; font-weight: 600; letter-spacing: 0.08em">WORKSPACES</div>
{wtlist}
{sec("TERMINALS","New terminal")}
{item("term","Terminal 1","zsh")}
{sec("BROWSERS","New browser tab")}
{item("globe","localhost:3000","storefront")}
</div>
<div style="display: flex; align-items: center; justify-content: space-between; gap: 24px; padding: 14px">
{acct}
{sett}
</div>
</div>'''
def step(icon,html):
    return f'<div style="display: flex; align-items: center; gap: 12px; height: 34px; color: #aea698"><span style="display: flex; color: #918979">{ico(I[icon],15)}</span><span>{html}</span></div>'
B='<span style="color: #f1ece3; font-weight: 500">'
chipbtn="display: flex; align-items: center; gap: 7px; height: 28px; padding: 0 10px; border: 1px solid #2a2724; border-radius: 8px; background: none; color: #f1ece3; font: 12px 'Geist', system-ui, sans-serif"
iconbtn="display: grid; place-items: center; width: 28px; height: 28px; padding: 0; border: 0; border-radius: 8px; background: none; color: #918979"
center=f'''<div style="display: flex; flex-direction: column; flex: 1; min-width: 0">
<div style="flex: 1"></div>
<div style="display: flex; align-items: flex-end; margin: 0 -256px 0 24px"><button type="button" class="open" style="position: relative; display: flex; align-items: center; gap: 7px; height: 30px; padding: 0 12px 0 14px; border: 0; border-radius: 14px 12px 0 0; background: #1e1c19; color: #f1ece3; font: 12px 'Geist', system-ui, sans-serif"><span style="position: absolute; bottom: 0; width: 10px; height: 10px; right: -10px; background: radial-gradient(circle at 100% 0, transparent 10px, #1e1c19 10.5px)"></span><span style="width: 7px; height: 7px; border-radius: 50%; background: #ffb3c1"></span>Claude Code{ico(I["chev"],12,"#918979")}</button><div style="display: flex; align-items: center; gap: 6px; margin: 0 0 6px 18px"><div class="row" style="display: flex; align-items: center; gap: 8px; height: 24px; padding: 0 12px 0 9px; border-radius: 999px; background: #0c0b0a; color: #918979; white-space: nowrap; font: 11.5px 'Geist Mono', ui-monospace, monospace"><span aria-hidden="true" style="display: grid; grid-template-columns: 2px 2px; gap: 2px; margin-right: 2px; cursor: grab"><span style="width: 2px; height: 2px; border-radius: 50%; background: #4a453e"></span><span style="width: 2px; height: 2px; border-radius: 50%; background: #4a453e"></span><span style="width: 2px; height: 2px; border-radius: 50%; background: #4a453e"></span><span style="width: 2px; height: 2px; border-radius: 50%; background: #4a453e"></span><span style="width: 2px; height: 2px; border-radius: 50%; background: #4a453e"></span><span style="width: 2px; height: 2px; border-radius: 50%; background: #4a453e"></span></span><span style="color: #87af87; font-weight: 700">● ox</span></div><div class="row" style="display: flex; align-items: center; gap: 8px; height: 24px; padding: 0 12px 0 9px; border-radius: 999px; background: #0c0b0a; color: #918979; white-space: nowrap; font: 11.5px 'Geist Mono', ui-monospace, monospace"><span aria-hidden="true" style="display: grid; grid-template-columns: 2px 2px; gap: 2px; margin-right: 2px; cursor: grab"><span style="width: 2px; height: 2px; border-radius: 50%; background: #4a453e"></span><span style="width: 2px; height: 2px; border-radius: 50%; background: #4a453e"></span><span style="width: 2px; height: 2px; border-radius: 50%; background: #4a453e"></span><span style="width: 2px; height: 2px; border-radius: 50%; background: #4a453e"></span><span style="width: 2px; height: 2px; border-radius: 50%; background: #4a453e"></span><span style="width: 2px; height: 2px; border-radius: 50%; background: #4a453e"></span></span><span style="color: #c1542d; font-weight: 700">Fable 5.2</span><span style="color: #6f685c">│</span><span><span style="color: #6cc36c">━━━━</span><span style="color: #6f685c">──────</span></span><span style="color: #6cc36c">42%</span><span style="color: #6f685c">│</span><span style="color: #6cc36c">$3.20</span></div><div class="row" style="display: flex; align-items: center; gap: 8px; height: 24px; padding: 0 12px 0 9px; border-radius: 999px; background: #0c0b0a; color: #918979; white-space: nowrap; font: 11.5px 'Geist Mono', ui-monospace, monospace"><span aria-hidden="true" style="display: grid; grid-template-columns: 2px 2px; gap: 2px; margin-right: 2px; cursor: grab"><span style="width: 2px; height: 2px; border-radius: 50%; background: #4a453e"></span><span style="width: 2px; height: 2px; border-radius: 50%; background: #4a453e"></span><span style="width: 2px; height: 2px; border-radius: 50%; background: #4a453e"></span><span style="width: 2px; height: 2px; border-radius: 50%; background: #4a453e"></span><span style="width: 2px; height: 2px; border-radius: 50%; background: #4a453e"></span><span style="width: 2px; height: 2px; border-radius: 50%; background: #4a453e"></span></span><span style="color: #6f685c">Usage</span><span><span style="color: #6cc36c">━━</span><span style="color: #6f685c">────────</span></span><span style="color: #6cc36c">18%</span></div><div class="tap" aria-label="3 more status items" style="display: flex; align-items: center; margin-left: 4px; padding: 0; border-radius: 999px"><span style="display: grid; place-items: center; width: 24px; height: 24px; box-sizing: border-box; margin-left: 0px; border: 2px solid #131211; border-radius: 50%; background: #24221f; color: #f0786a; font: 600 9.5px 'Geist Mono', ui-monospace, monospace">git</span><span style="display: grid; place-items: center; width: 24px; height: 24px; box-sizing: border-box; margin-left: -8px; border: 2px solid #131211; border-radius: 50%; background: #24221f; color: #7fb7c9; font: 600 9.5px 'Geist Mono', ui-monospace, monospace">ci</span><span style="display: grid; place-items: center; width: 24px; height: 24px; box-sizing: border-box; margin-left: -8px; border: 2px solid #131211; border-radius: 50%; background: #24221f; color: #aea698; font: 600 9.5px 'Geist Mono', ui-monospace, monospace">+1</span></div></div></div>
<div style="display: flex; align-items: center; gap: 8px; height: 44px; box-sizing: border-box; margin: 0 -256px 24px 24px; padding: 0 8px 0 18px; border-radius: 0 22px 22px 22px; background: #1e1c19">
<span style="flex: 1; color: #918979">Ask anything</span>
<button type="button" aria-label="Attach" class="tap" style="{iconbtn}">{ico(I["clip"],15)}</button><button type="button" aria-label="Send" class="key" style="display: grid; place-items: center; width: 28px; height: 28px; padding: 0; border: 0; border-radius: 50%; background: #24221f; color: #918979">{ico(I["up"],14)}</button>
</div>
</div>'''
I["chevr"]='<path d="m9 6 6 6-6 6"/>'
I["file"]='<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/>'
I["code"]='<path d="m8 7-5 5 5 5"/><path d="m16 7 5 5-5 5"/>'
I["braces"]='<path d="M9 4H8a2 2 0 0 0-2 2v3.5a2 2 0 0 1-2 2 2 2 0 0 1 2 2V18a2 2 0 0 0 2 2h1"/><path d="M15 4h1a2 2 0 0 1 2 2v3.5a2 2 0 0 0 2 2 2 2 0 0 0-2 2V18a2 2 0 0 1-2 2h-1"/>'
I["text"]='<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/><path d="M9 12h6M9 16h6"/>'
I["gear"]='<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1"/>'
KIND={"tsx":("code","#7fb7c9"),"json":("braces","#d0a868"),"md":("text","#a9c08f"),"git":("branch","#f0786a"),"cfg":("gear","#7fa3d8")}
def node(name,depth=0,kind="file",open_=False):
    lead=ico(I["chev" if open_ else "chevr"],12,"#918979") if kind=="dir" else '<span style="width: 12px; flex: none"></span>'
    if kind=="dir":
        icn=ico(I["folder"],14,"#ecdcbd").replace('fill="none"','fill="rgba(236, 220, 189, 0.16)"')
    else:
        k,c=KIND[kind]; icn=ico(I[k],14,c,1.8)
    col="#f1ece3" if kind=="dir" else "#aea698"
    return f'<div class="row" style="display: flex; align-items: center; gap: 7px; height: 26px; padding: 0 8px 0 {8+depth*16}px; border-radius: 7px; color: {col}">{lead}{icn}<span>{name}</span></div>'
tree="\n".join([node("app",0,"dir",True),node("cart",1,"dir"),node("checkout",1,"dir"),node("layout.tsx",1,"tsx"),node("page.tsx",1,"tsx"),node("components",0,"dir"),node("lib",0,"dir"),node("public",0,"dir"),node("tests",0,"dir"),node(".gitignore",0,"git"),node("package.json",0,"json"),node("README.md",0,"md"),node("tsconfig.json",0,"cfg")])
TAB=os.environ.get("TAB","Files"); OUT=os.environ.get("OUT","Selected"); TITLE=os.environ.get("TITLE","Repo selected")
NAG=0 if TAB=="Files" else 3
SURF="#171513"
def tabel(name,extra=""):
    if name==TAB:
        c="position: absolute; bottom: 0; width: 9px; height: 9px"
        return (f'<span style="position: relative; display: flex; align-items: center; gap: 6px; height: 30px; padding: 0 12px; border-radius: 10px 10px 0 0; background: {SURF}; color: #f1ece3; font-size: 12px; font-weight: 500">'
          f'<span style="{c}; left: -9px; background: radial-gradient(circle at 0 0, transparent 9px, {SURF} 9.5px)"></span>'
          f'<span style="{c}; right: -9px; background: radial-gradient(circle at 100% 0, transparent 9px, {SURF} 9.5px)"></span>{name}{extra}</span>')
    return f'<span class="tap" style="display: flex; align-items: center; gap: 6px; height: 24px; margin-bottom: 4px; padding: 0 10px; border-radius: 8px; color: #aea698; font-size: 12px">{name}{extra}</span>'
badge=f'<span style="display: grid; place-items: center; min-width: 16px; height: 16px; border-radius: 999px; background: #2f2c28; color: #aea698; font-size: 10.5px">{NAG}</span>'
tabs=f'<div style="display: flex; align-items: flex-end; gap: 2px; flex: none; padding: 10px 12px 0">{tabel("Files")}{tabel("Agents",badge)}{tabel("Changes")}</div>'
def acard(name,color,kids=(),note="",on=False):
    par=(f'<div class="row" style="display: flex; align-items: center; gap: 9px; height: 28px; padding: 0 10px; border-radius: 9px; {"background: #24221f" if on else ""}">'
      f'<span style="width: 7px; height: 7px; flex: none; border-radius: 50%; background: {color}"></span><span style="flex: 1; color: #f1ece3; font-size: 12.5px; font-weight: 500">{name}</span>'
      +(f'<span style="color: #d0a868; font-size: 11.5px">{note}</span>' if note else '')+'</div>')
    rows=""
    for i,(kn,kc) in enumerate(kids):
        last=i==len(kids)-1
        rows+=(f'<div class="row" style="position: relative; display: flex; align-items: center; gap: 8px; height: 24px; padding: 0 10px 0 30px; color: {"#aea698" if kc!="#6f685c" else "#918979"}; font-size: 12px">'
          f'<span aria-hidden="true" style="position: absolute; left: 13px; top: 0; width: 1px; height: {"12px" if last else "100%"}; background: #3d3934"></span>'
          f'<span aria-hidden="true" style="position: absolute; left: 13px; top: 12px; width: 10px; height: 1px; background: #3d3934"></span>'
          f'<span style="width: 5px; height: 5px; flex: none; border-radius: 50%; background: {kc}"></span><span>{kn}</span></div>')
    return par+rows
def crow(kind,name,path,add,rem):
    k,c=KIND[kind]
    return (f'<div class="row" style="display: flex; align-items: center; gap: 8px; height: 40px; padding: 0 10px; border-radius: 10px">{ico(I[k],14,c,1.8)}'
      f'<div style="display: flex; flex-direction: column; flex: 1; min-width: 0; line-height: 1.3"><span style="color: #f1ece3; font-size: 12.5px">{name}</span><span style="color: #918979; font-size: 11px">{path}</span></div>'
      f'<span style="font: 11.5px \'Geist Mono\', ui-monospace, monospace"><span style="color: #8fcf9b">+{add}</span> <span style="color: #f0786a">−{rem}</span></span></div>')
if TAB=="Files":
    panel=tree
elif TAB=="Agents":
    panel='<div style="display: flex; flex-direction: column; gap: 2px">'+acard("Claude Code","#ffb3c1",[("Explore","#6f685c"),("test-runner","#ffb3c1")],on=True)+acard("Codex","#d0a868",[("Explore","#6f685c")],"needs you")+acard("opencode","#6f685c")+'</div>'
else:
    panel=(f'<div style="display: flex; align-items: center; justify-content: space-between; padding: 4px 10px 8px; color: #aea698; font-size: 12px"><span>4 files changed</span><span style="font: 11.5px \'Geist Mono\', ui-monospace, monospace"><span style="color: #8fcf9b">+86</span> <span style="color: #f0786a">−12</span></span></div>'
      +crow("tsx","page.tsx","app/checkout",48,6)+crow("tsx","totals.tsx","components/cart",31,0)+crow("tsx","layout.tsx","app",4,5)+crow("json","package.json","",3,1)
      +'<button type="button" class="tap" style="display: grid; place-items: center; height: 34px; margin: 10px 2px 0; border: 0; border-radius: 999px; background: #2f2c28; color: #f1ece3; font: 500 12.5px \'Geist\', system-ui, sans-serif">Review changes</button>')
right=f'''<div style="position: absolute; right: 16px; top: 48px; display: flex; flex-direction: column; width: 248px; box-sizing: border-box; border-radius: 25px; background: #080706; box-shadow: inset 0 2px 5px rgba(5, 4, 3, 0.9), inset 0 -1px 0 rgba(241, 236, 227, 0.07); overflow: hidden">
{tabs}
<div style="display: flex; flex-direction: column; gap: 1px; padding: 10px 10px 14px; background: {SURF}">
{panel}
</div>
</div>'''
I["bell"]='<path d="M6 16.5V11a6 6 0 0 1 12 0v5.500l1.500 2h-15z"/><path d="M10 20.500a2 2 0 0 0 4 0"/>'
I["arrow"]='<path d="M5 12h14M13 6l6 6-6 6"/>'
NOPEN=os.environ.get("NOTIF")=="open"
NN=0 if TAB=="Files" else 1
nbadge=f'<span style="position: absolute; top: -3px; right: -4px; display: grid; place-items: center; min-width: 15px; height: 15px; box-sizing: border-box; padding: 0 4px; border-radius: 999px; background: #d0a868; color: #2a2212; font-size: 10px; font-weight: 700; box-shadow: 0 0 0 2px #0c0b0a">{NN}</span>' if NN else ''
bell=f'<button type="button" aria-label="Needs your attention" class="tap" style="position: relative; z-index: 1; display: grid; place-items: center; width: 26px; height: 26px; margin-left: auto; margin-right: 4px; padding: 0; border: 0; border-radius: 8px; background: {"#24221f" if NOPEN else "none"}; color: {"#f1ece3" if NN else "#918979"}">{ico(I["bell"],15)}{nbadge}</button>'
pop=f'''<div style="position: absolute; z-index: 5; right: 14px; top: 42px; width: 320px; box-sizing: border-box; padding: 8px; border: 1px solid #2a2724; border-radius: 16px; background: #1b1917; box-shadow: 0 18px 40px rgba(5, 4, 3, 0.6)">
<div style="display: flex; align-items: center; justify-content: space-between; padding: 6px 8px 8px"><span style="font-weight: 600">Needs your attention</span><span style="color: #918979; font-size: 11.5px">1 task</span></div>
<div class="row" style="display: flex; align-items: flex-start; gap: 10px; padding: 10px; border-radius: 10px; background: #24221f">
<span style="width: 7px; height: 7px; flex: none; margin-top: 6px; border-radius: 50%; background: #d0a868"></span>
<div style="display: flex; flex-direction: column; gap: 2px; flex: 1; min-width: 0"><span style="font-size: 12.5px; font-weight: 600">Fix the login redirect</span><span style="color: #aea698; font-size: 12px">Codex wants approval to run <span style="font-family: 'Geist Mono', ui-monospace, monospace; font-size: 11.5px; color: #ecdcbd">npm install</span></span><span style="color: #918979; font-size: 11px">storefront · main · 3m ago</span></div>
<span style="display: flex; padding-top: 3px; color: #918979">{ico(I["arrow"],14)}</span>
</div>
<div style="padding: 10px 8px 4px; color: #918979; font-size: 11.5px">Agents that are working or done don't show up here.</div>
</div>''' if NOPEN else ''

VIEW=os.environ.get("VIEW","single")
MAINPAD="0 264px 0 280px"
if VIEW!="single":
    import re as _re
    PB="#171513"
    _p=center.split("\n")
    selrow=_p[2].replace("margin: 0 -256px 0 24px","margin: 0 16px")
    cbar="\n".join(_p[3:7]).replace("margin: 0 -256px 24px 24px","margin: 0 16px 16px")
    comp=(selrow+"\n"+cbar).replace("#1e1c19","#26231f").replace("border-radius: 50%; background: #24221f; color: #918979","border-radius: 50%; background: #34312c; color: #918979").replace("border: 2px solid #131211","border: 2px solid "+PB)
    comp,_n=_re.subn(r'<button type="button" class="open".*?</button>','',comp,flags=_re.S); assert _n==1
    comp=comp.replace("margin: 0 0 6px 18px","margin: 0 0 8px 2px").replace("border-radius: 0 22px 22px 22px","border-radius: 22px")
    if VIEW.startswith("split"):
        for key in ("Fable 5\\.2","Usage"):
            comp,n=_re.subn(r'<div class="row" style="[^"]*">(?:(?!</div>).)*'+key+r'(?:(?!</div>).)*</div>','',comp); assert n==1,key
        comp=comp.replace(">+1</span>",">+3</span>")
    I["back"]='<path d="M19 12H5M11 6l-6 6 6 6"/>'
    I["fwd"]='<path d="M5 12h14M13 6l6 6-6 6"/>'
    I["reload"]='<path d="M20 11a8 8 0 1 0-2.300 6.300"/><path d="M20 4v7h-7"/>'
    def vicon(kind):
        if kind=="agent": return '<span style="width: 7px; height: 7px; flex: none; border-radius: 50%; background: #ffb3c1"></span>'
        if kind=="agent2": return '<span style="width: 7px; height: 7px; flex: none; border-radius: 50%; background: #d0a868"></span>'
        if kind=="draw": return ico(I["shapes"],13,"#aea698")
        if kind=="edit": return ico(I["code"],13,"#7fb7c9")
        return ico(I["term" if kind=="term" else "globe"],13,"#aea698")
    def vtab(kind,label,active,first):
        if active:
            c=f"position: absolute; bottom: 0; width: 10px; height: 10px"
            left="" if first else f'<span style="{c}; left: -10px; background: radial-gradient(circle at 0 0, transparent 10px, {PB} 10.5px)"></span>'
            sel=f'<span class="tap" aria-label="Change harness" style="display: grid; place-items: center; width: 18px; height: 18px; margin-left: -4px; border-radius: 6px; color: #aea698">{ico(I["chev"],12)}</span>' if kind.startswith("agent") else ''
            return (f'<span style="position: relative; display: flex; align-items: center; gap: 8px; height: 30px; margin-left: {0 if first else 8}px; padding: 0 10px 0 14px; border-radius: 10px 10px 0 0; background: {PB}; color: #f1ece3; font-size: 12px; font-weight: 500">{left}'
              f'<span style="{c}; right: -10px; background: radial-gradient(circle at 100% 0, transparent 10px, {PB} 10.5px)"></span>'
              f'{vicon(kind)}{label}{sel}<span class="tap" style="display: grid; place-items: center; width: 18px; height: 18px; border-radius: 6px; color: #918979">{ico(I["x"],10)}</span></span>')
        return f'<span class="tap" style="display: flex; align-items: center; gap: 8px; height: 24px; margin: 0 0 4px 6px; padding: 0 10px; border-radius: 8px; color: #aea698; font-size: 12px">{vicon(kind)}{label}</span>'
    def pane(tabsl,content,active=0):
        strip="".join(vtab(k,l,i==active,i==0) for i,(k,l) in enumerate(tabsl))
        strip+=f'<button type="button" aria-label="New tab" class="tap" style="display: grid; place-items: center; width: 24px; height: 24px; margin: 0 0 4px 4px; padding: 0; border: 0; border-radius: 8px; background: none; color: #918979">{ico(I["plus"],13)}</button>'
        rad="0 14px 14px 14px" if active==0 else "14px"
        return (f'<div style="display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0">'
          f'<div style="display: flex; align-items: flex-end; flex: none; height: 40px">{strip}</div>'
          f'<div style="display: flex; flex-direction: column; flex: 1; min-height: 0; border-radius: {rad}; background: {PB}; overflow: hidden">{content}</div></div>')
    MONOF="font: 12px 'Geist Mono', ui-monospace, monospace"
    def bubble(t): return f'<div style="align-self: flex-end; max-width: 80%; padding: 9px 14px; border-radius: 16px 16px 4px 16px; background: #26231f">{t}</div>'
    def say(t): return f'<div style="color: #d8d0c2">{t}</div>'
    def tool(verb,what,extra="",live=False):
        dot=f'<span style="width: 6px; height: 6px; flex: none; border-radius: 50%; background: {"#ffb3c1" if live else "#4a453e"}"></span>'
        return f'<div style="display: flex; align-items: center; gap: 9px; height: 26px; color: #918979; {MONOF}">{dot}<span style="color: #aea698">{verb}</span><span style="color: #d8d0c2">{what}</span>{extra}</div>'
    def pm(a,r): return f'<span><span style="color: #8fcf9b">+{a}</span> <span style="color: #f0786a">−{r}</span></span>'
    def chat(kind):
        if kind=="working":
            inner=(bubble("Add order totals to the checkout page.")+say("I'll add a totals component and wire it into checkout.")
              +'<div style="display: flex; flex-direction: column">'+tool("Read","app/checkout/page.tsx")+tool("Edited","components/cart/totals.tsx",pm(31,0))+tool("Edited","app/checkout/page.tsx",pm(48,6))+tool("Running","npm test","",True)+'</div>')
        elif kind=="approval":
            inner=(bubble("Fix the redirect after login.")+say("The redirect reads a stale session cookie. Updating the auth library fixes it.")
              +'<div style="display: flex; flex-direction: column">'+tool("Read","lib/auth.ts")+tool("Edited","lib/auth.ts",pm(9,4))+'</div>'
              +f'<div style="display: flex; align-items: center; justify-content: space-between; gap: 14px; padding: 12px 14px; border: 1px solid rgba(208, 168, 104, 0.35); border-radius: 14px; background: rgba(208, 168, 104, 0.06)"><div style="display: flex; flex-direction: column; gap: 2px; min-width: 0"><span style="font-weight: 600">Codex wants to run a command</span><span style="color: #ecdcbd; {MONOF}">npm install next-auth@latest</span></div>'
              +'<div style="display: flex; gap: 6px; flex: none"><button type="button" class="tap" style="height: 30px; padding: 0 14px; border: 0; border-radius: 999px; background: none; color: #aea698; font: 500 12.5px \'Geist\', system-ui, sans-serif">Deny</button><button type="button" class="key" style="height: 30px; padding: 0 16px; border: 0; border-radius: 999px; background: #ecdcbd; color: #2a2212; font: 600 12.5px \'Geist\', system-ui, sans-serif">Allow</button></div></div>')
        elif kind=="drawing":
            inner=(bubble("Draw the checkout architecture.")+say("I mapped the services the checkout touches and saved it as a diagram.")
              +'<div style="display: flex; flex-direction: column">'+tool("Read","app/checkout/page.tsx")+tool("Read","lib/stripe.ts")+tool("Wrote","diagrams/architecture.excalidraw")+'</div>')
        else:
            return ""
        return f'<div style="display: flex; flex-direction: column; gap: 14px; max-width: 620px; box-sizing: border-box; padding: 22px 24px 0">{inner}</div>'
    def agentp(kind): return chat(kind)+'<div style="flex: 1"></div>\n'+comp
    agentc=agentp(os.environ.get("CHAT",""))
    nb=f"display: grid; place-items: center; width: 26px; height: 26px; padding: 0; border: 0; border-radius: 8px; background: none; color: #918979"
    def blk(w,h,c="#e4dfd3",r=6): return f'<span style="display: block; width: {w}; height: {h}px; border-radius: {r}px; background: {c}"></span>'
    card=lambda: f'<div style="display: flex; flex-direction: column; gap: 8px; flex: 1">{blk("100%",92,"#e4dfd3",10)}{blk("70%",8,"#cfc8b9")}{blk("36%",8,"#dcd6c9")}</div>'
    browserc=(f'<div style="display: flex; align-items: center; gap: 4px; flex: none; height: 44px; padding: 0 10px">'
      f'<button type="button" aria-label="Back" class="tap" style="{nb}">{ico(I["back"],14)}</button><button type="button" aria-label="Forward" class="tap" style="{nb}">{ico(I["fwd"],14)}</button><button type="button" aria-label="Reload" class="tap" style="{nb}">{ico(I["reload"],14)}</button>'
      f'<div style="display: flex; align-items: center; gap: 8px; flex: 1; height: 28px; margin-left: 6px; padding: 0 12px; border-radius: 999px; background: #0c0b0a; color: #aea698; font: 12px \'Geist Mono\', ui-monospace, monospace">{ico(I["globe"],12,"#918979")}localhost:3000<span style="color: #918979">/checkout</span></div></div>'
      f'<div style="display: flex; flex-direction: column; gap: 18px; flex: 1; min-height: 0; margin: 0 8px 8px; padding: 22px 24px; border-radius: 10px; background: #f4f1ea; color: #23201b; overflow: hidden">'
      f'<div style="display: flex; align-items: center; justify-content: space-between"><span style="font-size: 15px; font-weight: 700; letter-spacing: -0.01em">storefront</span><span style="display: flex; gap: 14px; color: #6e675a; font-size: 12px"><span>Shop</span><span>Cart (2)</span></span></div>'
      f'<div style="font-size: 22px; font-weight: 700; letter-spacing: -0.02em">Checkout</div>'
      f'<div style="display: flex; gap: 14px">{card()}{card()}</div>'
      f'<div style="display: flex; flex-direction: column; gap: 10px; padding: 14px; border-radius: 10px; background: #ebe6db">'
      f'<div style="display: flex; justify-content: space-between; color: #6e675a; font-size: 12.5px"><span>Subtotal</span><span>$84.00</span></div>'
      f'<div style="display: flex; justify-content: space-between; color: #6e675a; font-size: 12.5px"><span>Shipping</span><span>$6.00</span></div>'
      f'<div style="display: flex; justify-content: space-between; font-size: 14px; font-weight: 700"><span>Total</span><span>$90.00</span></div>'
      f'<span style="display: grid; place-items: center; height: 36px; border-radius: 8px; background: #23201b; color: #f4f1ea; font-size: 13px; font-weight: 600">Pay now</span></div></div>')
    def tl(html): return f'<div style="white-space: pre">{html}</div>'
    Gn="#8fcf9b"; Mu="#918979"
    termc=('<div style="display: flex; flex-direction: column; gap: 3px; flex: 1; padding: 16px 18px; color: #aea698; font: 12.5px/1.5 \'Geist Mono\', ui-monospace, monospace">'
      +tl(f'<span style="color: {Gn}">→</span> <span style="color: #ecdcbd">storefront</span> git:(<span style="color: #ffb3c1">main</span>) <span style="color: #f1ece3">npm run dev</span>')
      +tl(f'<span style="color: {Mu}">&gt; storefront@0.1.0 dev</span>')
      +tl(f'<span style="color: {Mu}">&gt; next dev</span>')
      +tl(' ')
      +tl(f'  <span style="color: #f1ece3">Local:</span>   http://localhost:3000')
      +tl(f'  <span style="color: {Gn}">✓</span> Ready in 1.2s')
      +tl(f'  <span style="color: {Mu}">○ Compiling /checkout ...</span>')
      +tl(f'  <span style="color: {Gn}">✓</span> Compiled /checkout in 640ms')
      +tl(f'  GET /checkout <span style="color: {Gn}">200</span> in 712ms')
      +tl(f'  GET /api/cart <span style="color: {Gn}">200</span> in 38ms')
      +tl('<span style="display: inline-block; width: 7px; height: 14px; vertical-align: -2px; background: #aea698"></span>')
      +'</div>')
    def dnode(x,y,w,h,label,stroke,fill,shape="rect"):
        body=(f'<ellipse cx="{x+w/2}" cy="{y+h/2}" rx="{w/2}" ry="{h/2}" fill="{fill}" stroke="{stroke}" stroke-width="1.6"/>' if shape=="ellipse"
              else f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="10" fill="{fill}" stroke="{stroke}" stroke-width="1.6"/>')
        return body+f'<text x="{x+w/2}" y="{y+h/2+5}" text-anchor="middle" fill="#f1ece3" font-family="Geist, system-ui, sans-serif" font-size="14">{label}</text>'
    def darrow(x1,y1,x2,y2,label=""):
        t=f'<text x="{(x1+x2)/2+8}" y="{(y1+y2)/2-6}" fill="#918979" font-family="Geist, system-ui, sans-serif" font-size="11.5">{label}</text>' if label else ''
        return f'<line x1="{x1}" y1="{y1}" x2="{x2}" y2="{y2}" stroke="#aea698" stroke-width="1.5" marker-end="url(#ah)"/>'+t
    DSVG=('<svg viewBox="0 0 680 430" preserveAspectRatio="xMidYMid meet" style="width: 100%; height: 100%; display: block"><defs><marker id="ah" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M1 1 9 5 1 9" fill="none" stroke="#aea698" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></marker></defs>'
      +darrow(190,78,268,78,"HTTPS")+darrow(340,108,340,188)+darrow(270,220,196,318,"SQL")+darrow(412,220,488,220,"charges")+darrow(400,250,488,330,"sessions")
      +dnode(50,50,140,56,"Browser","#ecdcbd","rgba(236, 220, 189, 0.06)")
      +dnode(270,50,140,56,"storefront app","#7fb7c9","rgba(127, 183, 201, 0.10)")
      +dnode(270,190,140,60,"API routes","#7fb7c9","rgba(127, 183, 201, 0.10)")
      +dnode(60,320,150,62,"Postgres","#a9c08f","rgba(169, 192, 143, 0.10)","ellipse")
      +dnode(490,192,130,56,"Stripe","#ffb3c1","rgba(255, 179, 193, 0.08)")
      +dnode(490,318,130,56,"Auth","#d0a868","rgba(208, 168, 104, 0.08)")
      +'</svg>')
    I["shapes"]='<rect x="3.500" y="3.500" width="8" height="8" rx="1.500"/><circle cx="16.500" cy="16.500" r="4.200"/><path d="M12 14.500 8 20.500H3.500l4-6z"/>'
    I["cursor"]='<path d="M5 3.500 19 11l-6 1.800L10.500 19z"/>'
    I["rect"]='<rect x="4" y="5.500" width="16" height="13" rx="2"/>'
    I["diamond"]='<path d="M12 3.500 20.500 12 12 20.500 3.500 12z"/>'
    I["ellipse"]='<ellipse cx="12" cy="12" rx="8.500" ry="6.500"/>'
    I["line"]='<path d="M5 19 19 5"/>'
    I["pencil"]='<path d="M4 20l1-4L16 5l3 3L8 19z"/>'
    I["texti"]='<path d="M5 6V4.500h14V6M12 4.500v15M9 19.500h6"/>'
    I["eraser"]='<path d="M8 19 3.500 14.500 13 5l6.500 6.500L12 19z"/><path d="M8 19h12"/>'
    I["dl"]='<path d="M12 4v11M7 11l5 5 5-5M5 20h14"/>'
    def toolb(k,on=False): return f'<span class="tap" style="display: grid; place-items: center; width: 30px; height: 30px; border-radius: 8px; background: {"#34312c" if on else "none"}; color: {"#f1ece3" if on else "#aea698"}">{ico(I[k],15)}</span>'
    def drow(name,on=False): return f'<div class="row" style="display: flex; align-items: center; gap: 8px; height: 30px; padding: 0 10px; border-radius: 9px; background: {"#26231f" if on else "none"}; color: {"#f1ece3" if on else "#aea698"}">{ico(I["shapes"],13,"#918979")}<span>{name}</span></div>'
    def diag(showlist=True,state="Saved",conflict=False):
        lst=(f'<div style="display: flex; flex-direction: column; gap: 2px; width: 196px; flex: none; padding: 12px 8px; border-right: 1px solid #24221f">'
          f'<div style="display: flex; align-items: center; justify-content: space-between; padding: 0 2px 6px 10px"><span style="color: #918979; font-size: 11px; font-weight: 600; letter-spacing: 0.08em">DIAGRAMS</span><button type="button" aria-label="New diagram" class="tap" style="display: grid; place-items: center; width: 26px; height: 26px; padding: 0; border: 0; border-radius: 8px; background: none; color: #aea698">{ico(I["plus"],14)}</button></div>'
          +drow("architecture",True)+drow("checkout-flow")+drow("data-model")+'</div>') if showlist else ''
        scol={"Saved":"#918979","Edited":"#aea698","Not saved":"#d0a868"}[state]
        head=(f'<div style="display: flex; align-items: center; justify-content: space-between; flex: none; height: 44px; padding: 0 14px 0 16px"><div style="display: flex; align-items: baseline; gap: 10px"><span style="font-weight: 600">architecture</span><span style="color: {scol}; font-size: 11.5px">{state}</span></div>'
          f'<button type="button" class="tap" style="display: flex; align-items: center; gap: 7px; height: 28px; padding: 0 10px; border: 0; border-radius: 8px; background: none; color: #aea698; font: 12px \'Geist\', system-ui, sans-serif">{ico(I["dl"],13)}Export</button></div>')
        ban=(f'<div style="display: flex; align-items: center; justify-content: space-between; gap: 14px; flex: none; margin: 0 12px 8px; padding: 10px 12px 10px 14px; border: 1px solid rgba(208, 168, 104, 0.35); border-radius: 12px; background: rgba(208, 168, 104, 0.06)"><span>This diagram changed on disk while you were editing.</span>'
          '<div style="display: flex; gap: 6px; flex: none"><button type="button" class="tap" style="height: 28px; padding: 0 12px; border: 0; border-radius: 999px; background: none; color: #aea698; font: 500 12.5px \'Geist\', system-ui, sans-serif">Overwrite</button><button type="button" class="key" style="height: 28px; padding: 0 14px; border: 0; border-radius: 999px; background: #ecdcbd; color: #2a2212; font: 600 12.5px \'Geist\', system-ui, sans-serif">Reload from disk</button></div></div>') if conflict else ''
        tools="".join([toolb("cursor",True),toolb("rect"),toolb("diamond"),toolb("ellipse"),toolb("fwd"),toolb("line"),toolb("pencil"),toolb("texti"),toolb("eraser")])
        canvas=(f'<div style="position: relative; flex: 1; min-height: 0; margin: 0 8px 8px; border-radius: 10px; background-color: #0f0e0d; background-image: radial-gradient(#2a2724 1px, transparent 1px); background-size: 22px 22px; overflow: hidden">'
          f'<div style="position: absolute; top: 10px; left: 0; right: 0; display: flex; justify-content: center"><div style="display: flex; gap: 2px; padding: 4px; border-radius: 12px; background: #1e1c19; box-shadow: 0 6px 18px rgba(5, 4, 3, 0.5)">{tools}</div></div>'
          f'<div style="position: absolute; inset: 58px 24px 24px">{DSVG}</div>'
          f'<div style="position: absolute; left: 10px; bottom: 10px; display: flex; align-items: center; gap: 10px; height: 28px; padding: 0 10px; border-radius: 9px; background: #1e1c19; color: #aea698; font-size: 12px"><span>−</span><span>100%</span><span>+</span></div></div>')
        return f'<div style="display: flex; flex: 1; min-height: 0">{lst}<div style="display: flex; flex-direction: column; flex: 1; min-width: 0">{head}{ban}{canvas}</div></div>'

    K="#ffb3c1"; S_="#a9c08f"; N="#d0a868"; C="#6f685c"; T="#7fb7c9"; F="#ecdcbd"; P="#d8d0c2"
    def sp(c,t): return f'<span style="color: {c}">{t}</span>'
    CODE=[
     (sp(K,"import")+" { "+sp(T,"CartTotals")+" } "+sp(K,"from")+" "+sp(S_,"'@/components/cart/totals'"),""),
     (sp(K,"import")+" { "+sp(F,"getCart")+" } "+sp(K,"from")+" "+sp(S_,"'@/lib/cart'"),""),
     (sp(K,"import")+" { "+sp(F,"createPaymentIntent")+" } "+sp(K,"from")+" "+sp(S_,"'@/lib/stripe'"),""),
     ("",""),
     (sp(K,"export default async function")+" "+sp(F,"CheckoutPage")+"() {",""),
     ("  "+sp(K,"const")+" cart = "+sp(K,"await")+" "+sp(F,"getCart")+"()",""),
     ("  "+sp(K,"const")+" subtotal = cart.items."+sp(F,"reduce")+"((sum, item) =&gt; sum + item.price * item.qty, "+sp(N,"0")+")","add"),
     ("  "+sp(K,"const")+" shipping = subtotal &gt; "+sp(N,"7500")+" ? "+sp(N,"0")+" : "+sp(N,"600"),"add"),
     ("  "+sp(K,"const")+" intent = "+sp(K,"await")+" "+sp(F,"createPaymentIntent")+"(subtotal + shipping)","mod"),
     ("",""),
     ("  "+sp(K,"return")+" (",""),
     ("    &lt;"+sp(T,"main")+" "+sp(F,"className")+"="+sp(S_,'"checkout"')+"&gt;",""),
     ("      &lt;"+sp(T,"h1")+"&gt;Checkout&lt;/"+sp(T,"h1")+"&gt;",""),
     ("      "+sp(C,"{/* order summary */}"),""),
     ("      &lt;"+sp(T,"OrderSummary")+" "+sp(F,"items")+"={cart.items} /&gt;",""),
     ("      &lt;"+sp(T,"CartTotals")+" "+sp(F,"subtotal")+"={subtotal} "+sp(F,"shipping")+"={shipping} /&gt;","add"),
     ("      &lt;"+sp(T,"PayButton")+" "+sp(F,"clientSecret")+"={intent.client_secret} /&gt;",""),
     ("    &lt;/"+sp(T,"main")+"&gt;",""),
     ("  )",""),
     ("}",""),
    ]
    def editor(state="Saved",conflict=False,pad=False,cur=8):
        scol={"Saved":"#918979","Edited":"#aea698","Not saved":"#d0a868"}[state]
        head=(f'<div style="display: flex; align-items: center; justify-content: space-between; flex: none; height: 36px; padding: 0 {"280px" if pad else "16px"} 0 16px; font-size: 12px"><div style="display: flex; align-items: center; gap: 6px; color: #918979"><span>app</span><span style="color: #6f685c">/</span><span>checkout</span><span style="color: #6f685c">/</span><span style="color: #f1ece3; font-weight: 500">page.tsx</span></div>'
          f'<div style="display: flex; align-items: baseline; gap: 12px"><span style="color: {scol}; font-size: 11.5px">{state}</span><span style="color: #6f685c; font: 11px \'Geist Mono\', ui-monospace, monospace">TypeScript JSX</span></div></div>')
        ban=(f'<div style="display: flex; align-items: center; justify-content: space-between; gap: 14px; flex: none; margin: 0 {"276px" if pad else "12px"} 8px 12px; padding: 10px 12px 10px 14px; border: 1px solid rgba(208, 168, 104, 0.35); border-radius: 12px; background: rgba(208, 168, 104, 0.06)"><span>This file changed on disk while you were editing.</span>'
          '<div style="display: flex; gap: 6px; flex: none"><button type="button" class="tap" style="height: 28px; padding: 0 12px; border: 0; border-radius: 999px; background: none; color: #aea698; font: 500 12.5px \'Geist\', system-ui, sans-serif">Overwrite</button><button type="button" class="key" style="height: 28px; padding: 0 14px; border: 0; border-radius: 999px; background: #ecdcbd; color: #2a2212; font: 600 12.5px \'Geist\', system-ui, sans-serif">Reload from disk</button></div></div>') if conflict else ''
        CARET='<span style="display: inline-block; width: 1.5px; height: 15px; margin-left: 1px; vertical-align: -3px; background: #ecdcbd"></span>'
        rows=""
        for i,(code,mark) in enumerate(CODE):
            on=i==cur
            bar={"add":"#8fcf9b","mod":"#d0a868","":"transparent"}[mark]
            rows+=(f'<div style="display: flex; height: 20px; background: {"rgba(241, 236, 227, 0.045)" if on else "none"}">'
              f'<span style="width: 3px; flex: none; background: {bar}"></span><span style="width: 38px; flex: none; padding-right: 12px; text-align: right; color: {"#aea698" if on else "#6f685c"}">{i+1}</span>'
              f'<span style="white-space: pre; color: {P}">{code}{CARET if on else ""}</span></div>')
        body=f'<div style="flex: 1; min-height: 0; padding: 4px 0 12px; overflow: hidden; font: 12.5px/20px \'Geist Mono\', ui-monospace, monospace">{rows}</div>'
        return f'<div style="display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0">{head}{ban}{body}</div>'
    ALL=[("agent","Claude Code"),("term","Terminal 1"),("globe","localhost:3000")]
    if VIEW=="tabs":
        MAINPAD="0 0 0 280px"
        if WT=="fix": ALL=[("agent2","Codex"),("term","Terminal 1")]
        center=f'<div style="display: flex; flex: 1; min-width: 0; padding: 8px 12px 12px">{pane(ALL,agentc)}</div>'
    elif VIEW in ("edit","editconflict"):
        MAINPAD="0 0 0 280px"
        _d='<span aria-label="Unsaved" style="width: 6px; height: 6px; margin-left: 2px; border-radius: 50%; background: #ecdcbd"></span>' if VIEW=="editconflict" else ''
        center=f'<div style="display: flex; flex: 1; min-width: 0; padding: 8px 12px 12px">{pane([("agent","Claude Code"),("edit","page.tsx"+_d),("edit","totals.tsx"),("term","Terminal 1")],editor("Not saved" if VIEW=="editconflict" else "Saved",VIEW=="editconflict",True),1)}</div>'
    elif VIEW in ("draw","drawconflict"):
        MAINPAD="0 0 0 280px"; right=""
        center=f'<div style="display: flex; flex: 1; min-width: 0; padding: 8px 12px 12px">{pane(ALL+[("draw","Diagrams")],diag(True,"Not saved" if VIEW=="drawconflict" else "Saved",VIEW=="drawconflict"),3)}</div>'
    elif VIEW.startswith("solo"):
        _right_keep=right
        MAINPAD="0 0 0 280px"; right=""
        if VIEW=="soloedit": right=_right_keep
        body_={"soloedit":editor("Saved",False,True),"soloterm":termc,"solobrowser":browserc,"solodraw":diag(True,"Saved")}[VIEW]
        center=f'<div style="display: flex; flex: 1; min-width: 0; min-height: 0; padding: 12px"><div style="display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; border-radius: 14px; background: {PB}; overflow: hidden">{body_}</div></div>'
    elif VIEW in ("term","browser"):
        MAINPAD="0 0 0 280px"; right=""
        center=f'<div style="display: flex; flex: 1; min-width: 0; padding: 8px 12px 12px">{pane(ALL,termc if VIEW=="term" else browserc,1 if VIEW=="term" else 2)}</div>'
    else:
        MAINPAD="0 0 0 280px"; right=""
        VH='<div aria-hidden="true" style="align-self: center; width: 4px; height: 44px; flex: none; margin: 0 -7px; border-radius: 999px; background: #2f2c28; cursor: col-resize"></div>'
        HH='<div aria-hidden="true" style="align-self: center; width: 44px; height: 4px; flex: none; margin: -7px 0; border-radius: 999px; background: #2f2c28; cursor: row-resize"></div>'
        def row(*xs): return '<div style="display: flex; gap: 10px; flex: 1; min-width: 0; min-height: 0">'+VH.join(xs)+'</div>'
        def col(*xs): return '<div style="display: flex; flex-direction: column; gap: 4px; flex: 1; min-width: 0; min-height: 0">'+HH.join(xs)+'</div>'
        pA=lambda: pane([("agent","Claude Code")],agentc)
        pA2=lambda: pane([("agent","Codex")],agentc)
        pT=lambda: pane([("term","Terminal 1")],termc)
        pB=lambda: pane([("globe","localhost:3000")],browserc)
        L={"split": lambda: row(pane([("agent","Claude Code"),("term","Terminal 1")],agentc),pane([("globe","localhost:3000"),("globe","Docs")],browserc)),
           "splitwt": lambda: row(pane([("agent",'Claude Code')],agentp("working")),pane([("agent2",'Codex')],agentp("approval"))),
           "splitwt3": lambda: row(pane([("agent",'Claude Code')],agentp("working")),col(pane([("agent2",'Codex')],agentp("approval")),pB())),
           "splitdraw": lambda: row(pane([("agent","Claude Code")],chat("drawing")+'<div style="flex: 1"></div>\n'+comp),pane([("draw","Diagrams")],diag(False,"Saved"))),
           "splitedit": lambda: row(pane([("agent","Claude Code")],agentp("working")),pane([("edit","page.tsx"),("edit","totals.tsx")],editor("Saved"))),
           "splitedit3": lambda: row(pane([("edit","page.tsx"),("edit","totals.tsx")],editor("Saved")),col(pane([("agent","Claude Code")],agentp("working")),pT())),
           "splitv": lambda: col(pA(),pT()),
           "splitl": lambda: row(pA(),col(pB(),pT())),
           "splitb": lambda: col(row(pA(),pB()),pT()),
           "split3": lambda: row(pA(),pT(),pB()),
           "splitgrid": lambda: row(col(pA(),pT()),col(pB(),pA2()))}[VIEW]()
        center=f'<div style="display: flex; flex: 1; min-width: 0; min-height: 0; padding: 8px 12px 12px">{L}</div>'

if os.environ.get("SIDE")=="closed":
    side=f'''<div style="position: absolute; z-index: 3; left: 16px; bottom: 16px; display: flex; align-items: center; gap: 24px; padding: 7px; border-radius: 999px; background: #080706; box-shadow: inset 0 2px 5px rgba(5, 4, 3, 0.9), inset 0 -1px 0 rgba(241, 236, 227, 0.07)">
{acct}
{sett}
</div>'''
    MAINPAD=MAINPAD.replace("280px","0")
    _n=center.count("margin: 0 -256px 0 24px")+center.count('align-items: flex-end; margin: 0 16px"')
    center=(center.replace("margin: 0 -256px 0 24px","margin: 0 -256px 0 142px").replace("margin: 0 -256px 24px 24px","margin: 0 -256px 24px 142px")
      .replace('align-items: flex-end; margin: 0 16px"','align-items: flex-end; margin: 0 16px 0 134px"',1).replace("margin: 0 16px 16px; padding: 0 8px 0 18px","margin: 0 16px 16px 134px; padding: 0 8px 0 18px",1))
_br={"":"main","main":"main","feat":"feat/checkout-totals","fix":"fix/login-redirect","chore":"chore/upgrade-deps"}[os.environ.get("WT","")]
BRANCHTOP=(f'<span style="display: flex; align-items: center; gap: 7px; margin-left: 2px"><span style="color: #6f685c">/</span><span style="color: #ecdcbd; font: 12px \'Geist Mono\', ui-monospace, monospace">{_br}</span></span>' if os.environ.get("SIDE")=="closed" else "")
body=f'''<div style="position: relative; display: flex; flex-direction: column; width: 1280px; height: 800px; box-sizing: border-box; overflow: hidden; background: #0c0b0a; color: #f1ece3; font-family: 'Geist', system-ui, sans-serif; font-size: 13px; line-height: 1.45">
<div style="position: relative; display: flex; align-items: center; height: 40px; flex: none; padding: 0 14px">
<div style="display: flex; gap: 8px"><span style="width: 12px; height: 12px; border-radius: 50%; background: #3d3934"></span><span style="width: 12px; height: 12px; border-radius: 50%; background: #3d3934"></span><span style="width: 12px; height: 12px; border-radius: 50%; background: #3d3934"></span></div>
{bell}
<div style="position: absolute; left: 0; right: 0; display: flex; justify-content: center"><button type="button" aria-label="Switch repository" class="tap" style="display: flex; align-items: center; gap: 6px; height: 26px; padding: 0 8px 0 10px; border: 0; border-radius: 8px; background: none; color: #f1ece3; font: 500 12.5px 'Geist', system-ui, sans-serif">storefront{ico('<path d="m8 9 4-4 4 4"/><path d="m8 15 4 4 4-4"/>',13,"#918979")}</button>{BRANCHTOP}</div>
</div>
<div style="display: flex; flex: 1; min-height: 0; padding: 0 8px 8px">
{side}
<div style="display: flex; flex: 1; min-width: 0; box-sizing: border-box; padding: {MAINPAD}; border-radius: 18px; background: #131211; overflow: hidden">
{center}
</div>
{right}
</div>
{pop}
</div>
'''
out=head+body+tail
out=out.replace("<title>Repo selected</title>",f"<title>{TITLE}</title>"); open(f"project/{OUT}.dc.html","w").write(out)
P=os.environ["PREV"]; os.makedirs(P,exist_ok=True)
css=out.split("<style>")[1].split("</style>")[0]
open(P+f"/{OUT}.html","w").write('<!doctype html><meta charset="utf-8"><style>'+css+'</style><body style="margin:0;background:#000">'+body+"</body>")
print(len(out))
