"""Run with Python Playwright and Chromium to check the NFC registration screen."""
import os
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


root = Path(__file__).resolve().parents[1]
origin = "http://localhost"
workers = []
card_url = origin + "/tool-kiosk#card=" + "a" * 64


def serve(route):
    path = route.request.url.split("?", 1)[0].removeprefix(origin)
    if path == "/api/tools/workers":
        if route.request.method == "GET":
            route.fulfill(json={"workers": workers, "smsReady": True})
            return
        operation = route.request.post_data_json
        if operation["action"] == "save":
            if operation["id"]:
                assert operation["id"] == workers[0]["id"]
                assert operation["issueCard"] is False
                workers[0].update(name=operation["name"], phone=operation["phone"], company=operation["company"], birthDatePrefix=operation["birthDatePrefix"])
                route.fulfill(json={"id": workers[0]["id"], "worker": workers[0]})
                return
            assert operation["phone"] == "01012345678"
            assert operation["issueCard"] is True
            assert operation["birthDatePrefix"] == "900101"
            worker = {"id": "worker-1", "name": operation["name"],
                      "phone": operation["phone"], "company": operation["company"],
                      "birthDatePrefix": operation["birthDatePrefix"], "active": False}
            workers.append(worker)
            route.fulfill(json={"id": worker["id"], "worker": worker, "cardUrl": card_url})
            return
        assert operation["action"] == "confirm"
        assert operation["card"] == "a" * 64
        workers[0]["active"] = True
        route.fulfill(json={"id": workers[0]["id"], "worker": workers[0]})
        return
    if path in ("/tool-workers.html", "/tool-workers.js", "/tool-list-sort.js", "/tool-ui.css"):
        route.fulfill(path=root / path.lstrip("/"))
    else:
        route.abort()


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(
        executable_path=os.environ.get("CHROMIUM_PATH") or None
    )
    page = browser.new_page(viewport={"width": 360, "height": 760}, is_mobile=True)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.route(origin + "/**", serve)
    page.add_init_script("""window.NDEFReader = class {
      write(message) { window.tagContents = message.records[0].data; return new Promise(resolve => window.finishWrite = resolve); }
      async scan() { window.finishRead = () => this.onreading({message:{records:[{recordType:'url',data:new TextEncoder().encode(window.tagContents)}]}}); }
    };""")
    page.goto(origin + "/tool-workers.html")
    name = page.get_by_label("이름", exact=True)
    phone = page.get_by_label("휴대전화 번호")
    typography = page.evaluate("""() => [
        '.tool-nav [aria-current]', '.tool-workspace h1', '#form-heading',
        '#worker-form label', '#worker-form input', '#save-worker'
    ].map(selector => {
        const style = getComputedStyle(document.querySelector(selector));
        return [style.fontSize, style.fontFamily];
    })""")
    assert [size for size, _ in typography] == ["14px", "12px", "12px", "12px", "12px", "12px"], typography
    assert all("Malgun Gothic" in family for _, family in typography), typography
    name.fill("초안")
    phone.fill("01012345678")
    expect(phone).to_have_value("010-1234-5678")
    page.get_by_role("button", name="새 작업자").click()
    expect(name).to_have_value("")
    expect(name).to_be_focused()
    expect(phone).to_have_value("")
    name.fill("테스트 작업자")
    phone.fill("01012345678")
    page.get_by_label("회사명").fill("테스트 협력사")
    birth = page.get_by_label("생년월일 (주민번호 앞자리)")
    expect(birth).to_have_attribute("placeholder","예: 900101")
    birth.fill("900101")
    expect(birth).to_have_value("90-01-01")
    expect(name).to_have_attribute("placeholder","예: 김민수")
    page.get_by_role("button", name="저장하고 NFC 등록").click()
    expect(page.locator("#card-worker")).to_contain_text("테스트 작업자")
    expect(page.locator("#card-url")).to_have_value(card_url)
    expect(page.locator("#workers")).to_contain_text("테스트 작업자")
    page.get_by_role("button", name="Android 웹 쓰기").click()
    expect(page.locator("#read-form")).to_be_hidden()
    page.get_by_role("button", name="iPhone NFC Tools").click()
    expect(page.locator("#read-form")).to_be_visible()
    page.get_by_role("button", name="Android 웹 쓰기").click()
    page.get_by_role("button", name="빈 카드에 쓰기").click()
    expect(page.locator("#nfc-stage")).to_have_attribute("data-phase","writing")
    page.evaluate("window.finishWrite()")
    expect(page.locator("#nfc-stage")).to_have_attribute("data-phase","written")
    page.get_by_role("button", name="카드 다시 읽기").click()
    expect(page.locator("#nfc-stage")).to_have_attribute("data-phase","reading")
    page.evaluate("window.finishRead()")
    expect(page.locator("#workers")).to_contain_text("카드 발급됨")
    page.reload()
    expect(page.locator("#workers")).to_contain_text("카드 발급됨")
    name.fill("중복 작업자")
    phone.fill("01012345678")
    page.get_by_role("button", name="저장하고 NFC 등록").click()
    expect(page.locator("#status")).to_contain_text("이미 등록된 전화번호")
    expect(page.locator("#workers tr")).to_have_count(1)
    toggle = page.locator("#toggle-worker-form")
    toggle.click()
    expect(name).to_be_hidden()
    edit = page.get_by_role("button", name="수정", exact=True)
    edit.click()
    expect(page.get_by_role("dialog")).to_be_visible()
    expect(page.get_by_role("heading", name="테스트 작업자 정보 수정")).to_be_visible()
    expect(page.locator("#edit-card-status")).to_have_text("NFC 카드 발급됨")
    expect(page.get_by_role("button", name="저장하고 NFC 등록")).not_to_be_visible()
    expect(phone).to_have_value("010-1234-5678")
    expect(page.get_by_label("회사명")).to_have_value("테스트 협력사")
    expect(page.get_by_label("생년월일 (주민번호 앞자리)")).to_have_value("90-01-01")
    expect(page.locator("#workers")).not_to_contain_text("900101")
    name.fill("취소할 수정")
    page.get_by_role("button", name="취소", exact=True).click()
    expect(page.get_by_role("dialog")).not_to_be_visible()
    expect(edit).to_be_focused()
    expect(name).to_be_hidden()
    expect(page.locator("#workers")).to_contain_text("테스트 작업자")
    edit.click()
    name.fill("수정한 작업자")
    phone.fill("01098765432")
    page.get_by_role("button", name="변경사항 저장").click()
    expect(page.locator("#workers")).to_contain_text("수정한 작업자")
    expect(page.locator("#workers")).to_contain_text("010-9876-5432")
    expect(page.locator("#workers")).to_contain_text("카드 발급됨")
    expect(page.locator("#issued")).to_be_hidden()
    page.reload()
    expect(page.locator("#workers")).to_contain_text("수정한 작업자")
    expect(page.locator("#workers")).to_contain_text("010-9876-5432")
    expect(page.locator("#workers")).to_contain_text("카드 발급됨")
    workers.extend({"id":f"fixture-{i}", "name":f"추가 작업자 {i}",
                    "phone":f"010000000{i:02}", "active":False} for i in range(11))
    page.reload()
    expect(page.locator("#workers tr")).to_have_count(10)
    page.get_by_role("button", name="다음", exact=True).click()
    expect(page.locator("#workers tr")).to_have_count(2)
    page.locator('[data-sort-key="name"]').click()
    expect(page.locator('[data-sort-key="name"]').locator("..")).to_have_attribute("aria-sort","ascending")
    page.locator('[data-sort-key="name"]').click()
    expect(page.locator('[data-sort-key="name"]').locator("..")).to_have_attribute("aria-sort","descending")
    page.locator('[data-sort-key="company"]').click()
    expect(page.locator('[data-sort-key="company"]').locator("..")).to_have_attribute("aria-sort","ascending")
    page.locator('[data-sort-key="active"]').click()
    expect(page.locator("#workers tr").first).to_contain_text("활성 카드 없음")
    page.locator('[data-sort-key="active"]').click()
    expect(page.locator("#workers tr").first).to_contain_text("카드 발급됨")
    page.get_by_role("button", name="NFC 발급 완료").click()
    expect(page.locator("#workers tr")).to_have_count(1)
    expect(page.locator("#workers")).to_contain_text("수정한 작업자")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    assert not errors, errors
    print("PASS mobile registration, NFC confirmation, persisted list, duplicate, edit, cancellation and layout")
    browser.close()
