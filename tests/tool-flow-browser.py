"""Check dashboard layout and tool transactions with simulated NFC, QR and camera."""
import json
import os
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

root = Path(__file__).resolve().parents[1]
origin = "http://localhost"
card = "a" * 64
items = [{"id":f"AURORA-00{i}","name":f"공구 {i}","kit":[],"status":"상","stamp":"stored"} for i in (1,2)]
loans = []
messages = []
sms_rows = []
asset_data = json.loads((root / "assets.json").read_text())
asset_data["assets"] = [dict(asset_data["assets"][0], id=t["id"], item=t["name"],
                             category="공기구", model="", tool={"state":"stored"}) for t in items]

def route_handler(route):
    req = route.request
    path = req.url.split("?",1)[0].removeprefix(origin)
    if path == "/api/session":
        route.fulfill(json={"ok":True})
    elif path == "/api/data":
        route.fulfill(json=asset_data,headers={"X-Generation":"1"})
    elif path == "/api/tools/admin-sms":
        route.fulfill(json={"transactions":sms_rows,"reminders":[],"smsReady":True})
    elif path == "/api/tools/manual-reminder":
        route.fulfill(json={"groups":[]} if req.method=="GET" else {})
    elif path == "/api/tools/card":
        assert req.post_data_json["card"] == card
        route.fulfill(json={"name":"테스트 작업자","role":"worker"})
    elif path == "/api/tools/list":
        route.fulfill(json={"out":items,"return":loans,"missing":[]})
    elif path == "/api/tools/sms":
        route.fulfill(json={"sms":["발송 접수","발송 접수"]})
    elif path == "/api/tools/commit":
        body = req.post_data_buffer
        transaction = json.loads(body.split(b'name="transaction"\r\n\r\n',1)[1].split(b'\r\n',1)[0])
        assert b"filename=\"evidence.jpg\"" in body and b"\xff\xd8\xff" in body
        if transaction["kind"] == "out":
            assert len(transaction["items"]) == 2
            loans.extend({**t,"stamp":"loan"} for t in items)
        else:
            assert len(transaction["items"]) == 1
            loans[:] = [t for t in loans if t["id"] != transaction["items"][0]["id"]]
        messages.append(transaction["kind"])
        route.fulfill(json={"partial":False,"sms":["발송 요청","발송 요청"]})
    elif path in ("/","/tool-kiosk","/tool-kiosk.html","/tool-kiosk.js","/tool-ui.css","/material-core.js"):
        file = "index.html" if path=="/" else "tool-kiosk.html" if path=="/tool-kiosk" else path.lstrip("/")
        route.fulfill(path=root / file)
    else:
        route.abort()

with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path=os.environ.get("CHROMIUM_PATH") or None,args=["--use-fake-device-for-media-stream","--use-fake-ui-for-media-stream"])
    ctx=browser.new_context(viewport={"width":1250,"height":820}, permissions=["camera"])
    ctx.route("**/*",route_handler)
    page=ctx.new_page()
    errors=[]
    page.on("pageerror",lambda e: errors.append(str(e)))
    page.add_init_script("""window.assetPageRendered = false;
      new MutationObserver(records => {
        for (const record of records) {
          if (record.target.id === 'view' && [...record.addedNodes].some(node =>
            node.nodeType === 1 && node.matches('.asset-actions'))) window.assetPageRendered = true;
        }
      }).observe(document,{subtree:true,childList:true});""")
    page.goto(origin+"/?toolAdmin=1")
    expect(page.get_by_role("heading",name="공구 현황",exact=True)).to_be_visible()
    hierarchy = page.evaluate("""() => {
        const style = selector => getComputedStyle(document.querySelector(selector));
        return ['.tool-nav [data-tool-nav]', '#tool-dashboard-title',
                '.tool-metrics strong', '#tool-inventory-list-title']
            .map(selector => [parseFloat(style(selector).fontSize), style(selector).fontWeight]);
    }""")
    menu, title, metric, list_title = hierarchy
    assert menu[1] == title[1] == "700", hierarchy
    assert list_title[0] < menu[0] < title[0] < metric[0], hierarchy
    expect(page.locator("#asset-count")).to_have_text("2건")
    expect(page.locator(".hdr")).to_be_hidden()
    assert not page.evaluate("window.assetPageRendered")
    for width in (713, 980, 1250):
        page.set_viewport_size({"width":width,"height":820})
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), width
        expect(page.get_by_text("AURORA-001",exact=False).filter(visible=True).last).to_be_visible()
        expect(page.get_by_text("AURORA-002",exact=False).filter(visible=True).last).to_be_visible()
    page.get_by_role("button",name="창고 보관 2개").click()
    expect(page.locator("#asset-count")).to_have_text("2건")
    page.get_by_role("button",name="미반납 현황",exact=True).click()
    expect(page.locator("#tool-reminders")).to_have_text("미반납 내역이 없습니다.")
    expect(page.locator("#tool-overview-disclosure")).not_to_have_attribute("open","")
    page.locator("#tool-reminders").locator("..").locator("summary").click()
    expect(page.locator("#tool-reminders")).to_be_hidden()
    page.locator("#tool-reminders").locator("..").locator("summary").click()
    expect(page.locator("#tool-reminders")).to_be_visible()
    page.get_by_role("button",name="문자 발송 기록").click()
    expect(page.get_by_role("heading",name="문자 발송 기록",exact=True)).to_be_visible()
    expect(page.locator("#tool-inventory-view")).to_be_hidden()
    expect(page.get_by_role("columnheader",name="발송 일시")).to_be_visible()
    expect(page.get_by_text("발송 기록이 없습니다.")).to_be_visible()
    sms_rows.append({"at":"2026-12-16T01:00:00.000Z","sentAt":["2026-12-16T01:00:01.000Z",None],
                     "name":"테스트 작업자","kind":"out","items":["공구 1"],"sms":["발송 접수","발송 대기"],
                     "message":"반출 완료 안내"})
    page.reload()
    expect(page.get_by_role("cell",name="공구 1",exact=True)).to_have_count(2)
    expect(page.get_by_role("cell",name="발송 접수",exact=True)).to_be_visible()
    policy = page.locator("#tool-sms-view summary").filter(has_text="미반납 자동 독촉")
    expect(page.get_by_text("당일 16:00 · 다음 날 09:00 자동 알림")).to_be_hidden()
    policy.click()
    expect(page.get_by_text("당일 16:00 · 다음 날 09:00 자동 알림")).to_be_visible()
    policy.click()
    expect(page.get_by_text("당일 16:00 · 다음 날 09:00 자동 알림")).to_be_hidden()
    sms_rows.extend({**sms_rows[0],"name":f"작업자 {i}"} for i in range(18))
    page.reload()
    sms_scroll = page.locator("#tool-sms-view .tool-list-panel .tool-list-scroll")
    sms_header = sms_scroll.get_by_role("columnheader",name="발송 일시")
    expect(sms_header).to_be_visible()
    sms_header_top = sms_header.bounding_box()["y"]
    sms_scroll.evaluate("el => el.scrollTop = 300")
    assert sms_scroll.evaluate("el => el.scrollTop") > 0
    assert abs(sms_header.bounding_box()["y"]-sms_header_top) < 2
    expect(page.locator("#tool-inventory-view")).to_be_hidden()
    expect(page.locator(".hdr")).to_be_hidden()
    expect(page.get_by_role("navigation",name="공구 관리")).to_be_visible()
    page.get_by_role("button",name="공구 현황",exact=True).click()
    expect(page.locator("#tool-sms-view")).to_be_hidden()
    extra_assets = [dict(asset_data["assets"][0], id=f"AURORA-{i:03}",item=f"공구 {i}")
                    for i in range(3,43)]
    asset_data["assets"].extend(extra_assets)
    page.reload()
    expect(page.locator("#asset-count")).to_have_text("42건")
    overview = page.locator("#tool-overview-disclosure")
    overview.locator("summary").click()
    expect(page.get_by_role("heading",name="공구 검색")).to_be_hidden()
    expect(page.locator("#asset-count")).to_be_visible()
    scroll_box = page.locator("#asset-list")
    header = scroll_box.locator("thead th").first
    nav = page.get_by_role("navigation",name="공구 관리")
    header_top, nav_top = header.bounding_box()["y"], nav.bounding_box()["y"]
    scroll_box.evaluate("el => el.scrollTop = 420")
    assert scroll_box.evaluate("el => el.scrollTop") > 0
    assert abs(header.bounding_box()["y"]-header_top) < 2
    assert abs(nav.bounding_box()["y"]-nav_top) < 2
    assert page.evaluate("window.scrollY") == 0
    page.reload()
    expect(page.get_by_role("heading",name="공구 검색")).to_be_hidden()
    overview.locator("summary").click()
    expect(page.get_by_role("heading",name="공구 검색")).to_be_visible()
    ctx.add_init_script("window.BarcodeDetector = class { async detect(){ return window.testQR ? [{rawValue:window.testQR}] : []; } };")
    page.set_viewport_size({"width":360,"height":760})
    def authenticate():
        page.goto(origin+"/tool-kiosk#card="+card)
        expect(page.get_by_role("button",name="대여하기")).to_be_visible()
        expect(page.get_by_role("navigation",name="공구 관리")).to_be_visible()
    def scan(id, count):
        page.evaluate("(id) => { window.testQR = id; }",id)
        expect(page.locator("#count")).to_have_text(str(count))
    def capture(out):
        page.get_by_role("button",name="구성품 확인").click()
        for box in page.get_by_role("checkbox",name="본체 확인").all():
            box.check()
        if not out:
            page.get_by_label("상태").select_option("상")
        page.get_by_role("button",name="촬영으로").click()
        page.get_by_role("button",name="촬영 시작").click()
        page.get_by_role("button",name="반출 확정" if out else "반납 확정",exact=True).click(timeout=8000)
        expect(page.get_by_role("heading",name="반출 완료" if out else "반납 완료")).to_be_visible()
    page.goto(origin+"/tool-kiosk")
    expect(page.locator("#tool-steps [aria-current]")).to_have_text("카드 확인")
    expect(page.get_by_text("카드 주소로 들어가기")).to_have_count(0)
    authenticate()
    expect(page.locator("#tool-steps [aria-current]")).to_have_text("업무 선택")
    page.get_by_role("button",name="대여하기").click()
    expect(page.locator("#tool-mode")).to_have_text("대여 진행 중")
    expect(page.locator("#scanner-state")).to_contain_text("인식 대기")
    scan(items[0]["id"],1)
    scan(items[1]["id"],2)
    page.get_by_role("button",name="공구 1 빼기").click()
    expect(page.locator("#count")).to_have_text("1")
    scan(items[0]["id"],2)
    capture(True)
    page.get_by_role("button",name="처음으로").click()
    authenticate()
    page.get_by_role("button",name="반납하기").click()
    expect(page.get_by_text("내 미반납 2건")).to_be_visible()
    expect(page.locator("#scanner-state")).to_contain_text("인식 대기")
    scan(items[0]["id"],1)
    capture(False)
    expect(page.locator("#sms-result")).to_contain_text("발송 접수")
    assert len(loans)==1 and messages==["out","return"]
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    assert not errors,errors
    print("PASS dashboard links, two QR scans, evidence capture, partial inventory return, SMS status")
