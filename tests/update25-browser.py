"""Isolated mobile-width Chrome smoke. Requires Python Playwright + Chromium; no live API/host."""
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from functools import partial
from pathlib import Path
from threading import Thread
from playwright.sync_api import sync_playwright
import os

class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *_): pass

root = Path(__file__).resolve().parent.parent
server = ThreadingHTTPServer(('127.0.0.1',0), partial(Quiet,directory=str(root)))
thread = Thread(target=server.serve_forever,daemon=True)
thread.start()
try:
    with sync_playwright() as driver:
        browser = driver.chromium.launch(executable_path=os.environ.get('CHROMIUM','/usr/bin/chromium'), args=['--no-sandbox','--disable-dev-shm-usage'])
        p = browser.new_page(viewport={'width':390,'height':844},is_mobile=True,has_touch=True)
        errors=[]; p.on('pageerror',lambda e: errors.append(str(e)))
        p.goto(f'http://127.0.0.1:{server.server_port}/tests/ui-playground.html?tab=api')
        p.wait_for_function("document.querySelector('#pg-status-line').textContent.includes('就绪')")
        box=p.locator('#wc-chat-disable-response-format-json')
        assert box.is_visible()
        box.check()
        p.locator('#wc-save-chat-profile').click()
        p.wait_for_function("window.__ST_WIKICORE_APP__.settingsStore.get().api.profiles[0].disableResponseFormatJson === true")
        p.locator('#wc-tab-agent').click()
        p.locator('.wc-agent-create summary').click()
        form=p.locator('[data-create-form]')
        form.locator('[name=category]').select_option('location')
        form.locator('[name=title]').fill('茶屋')
        form.locator('[name=summary]').fill('窗台摆着一盆薄荷。')
        form.locator('[name=body]').fill('木桌靠窗。')
        form.locator('button').click()
        p.locator('[data-agent="confirm-write"]').first.click()
        p.wait_for_function("""async()=>{const v=window.__ST_WIKICORE_APP__.vcs; const h=await v.getHeadCommit();
            const fs=await v.readTreeFiles(h.tree);return Object.keys(fs).some(k=>k.includes('茶屋')&&fs[k].includes('木桌靠窗'));}""")
        p.locator('#wc-tab-api').click()
        assert box.is_checked()
        # Artificially delay the referenced HEAD, exactly as when storage did not arrive with chat metadata.
        p.evaluate('''async () => {
          const a=window.__ST_WIKICORE_APP__, meta=a.getChatMetadata(), h=await a.vcs.getHeadCommit();
          window.__testGoodPointer=a.vcs.buildMetadataPointer(h);
          meta.wikicore={...window.__testGoodPointer,head_commit:'fixture-unavailable'};
          await a.handleChatChanged(); a.workspace.open('agent');
        }''')
        p.get_by_role('button',name='重新读取当前聊天').wait_for()
        assert p.locator('[data-create-form]').count()==0
        p.evaluate('''()=>{ const a=window.__ST_WIKICORE_APP__;if(a.getChatMetadata().wikicore.head_commit!=='fixture-unavailable')throw Error('pointer overwritten');
          a.getChatMetadata().wikicore=window.__testGoodPointer;}''')
        p.get_by_role('button',name='重新读取当前聊天').click()
        p.locator('.wc-agent-create summary').wait_for()
        p.evaluate('''async()=>{const a=window.__ST_WIKICORE_APP__, c=a.getStContext();
          c.chatId='fresh-fixture';c.chat=[{mes:'你好',is_user:false}];c.chatMetadata={};
          await a.handleChatChanged();a.workspace.open('runner');
          if(c.chatMetadata.wikicore || a.vcs.activeHeadCommitId)throw Error('unexpected automatic creation');}''')
        p.get_by_role('button',name='建立空白 Wiki').click()
        p.wait_for_function("window.__ST_WIKICORE_APP__.getChatMetadata()?.wikicore?.head_commit && !window.__ST_WIKICORE_APP__.getChatLoadStatus().blocked")
        assert not errors,errors
        print('PASS Chromium 390x844: save JSON preference, reopen tab, create location manually, approve, read committed page + corrupt HEAD blocks writes, recover on Retry + new chat one-click initialization (mock host/provider; real DOM/WASM).')
        browser.close()
finally:
    server.shutdown()
    server.server_close()
