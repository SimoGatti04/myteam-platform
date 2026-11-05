#!/usr/bin/env python3
"""Real local voting happy path: Web -> Vite proxy -> Fastify -> PostgreSQL 16.

Prerequisites (started separately by the operator):
  - ephemeral PostgreSQL 16 (TEST_DATABASE_URL)
  - tests/browser/start-test-api.ts (TEST_DATABASE_URL, QA_TEST_API_PORT=3000)
  - `pnpm --filter @myteam/web dev --host 127.0.0.1 --port 5173`

The API harness accepts the explicit, non-production test token
`test-admin-token`. No Logto tenant, secret or production credential is used.
"""
from __future__ import annotations

import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

API_BASE = os.environ.get("API_BASE_URL", "http://127.0.0.1:3000")
WEB_BASE = os.environ.get("WEB_BASE_URL", "http://127.0.0.1:5173")
ADMIN_TOKEN = os.environ.get("ADMIN_TOKEN", "test-admin-token")
CHROME = os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE")
SCREENSHOT = Path(__file__).resolve().parents[1] / "evidence" / "web-voting-ui" / "e2e-public-announced.png"


def checkpoint(message: str) -> None:
    print(f"[e2e] {message}", flush=True)


def api(path: str, method: str = "GET", body: dict | None = None) -> object:
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(
        f"{API_BASE}{path}",
        data=data,
        method=method,
        headers={
            "Authorization": f"Bearer {ADMIN_TOKEN}",
            "Content-Type": "application/json",
        },
    )
    with urllib.request.urlopen(request, timeout=15) as response:
        payload = response.read()
        return json.loads(payload) if payload else None


def ensure_players() -> list[dict]:
    players = api("/api/v1/admin/players")
    assert isinstance(players, list)
    if len(players) < 2:
        for name in ("Mario Rossi", "Luigi Bianchi"):
            if not any(player["displayName"] == name for player in players):
                api("/api/v1/admin/players", "POST", {"displayName": name})
        players = api("/api/v1/admin/players")
    assert isinstance(players, list) and len(players) >= 2, players
    return players


def wait_http(url: str, timeout: float = 20) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=2):
                return
        except (urllib.error.URLError, TimeoutError, OSError):
            time.sleep(0.25)
    raise RuntimeError(f"service not ready: {url}")


def main() -> int:
    wait_http(f"{API_BASE}/health")
    wait_http(WEB_BASE)
    ensure_players()
    checkpoint("players ready")

    title = f"E2E Miglior prestazione {uuid.uuid4().hex[:8]}"
    with sync_playwright() as playwright:
        launch_options: dict[str, object] = {
            "args": ["--no-sandbox", "--disable-gpu", "--single-process"],
        }
        if CHROME:
            launch_options["executable_path"] = CHROME
        admin_browser = playwright.chromium.launch(**launch_options)
        guest_browser = playwright.chromium.launch(**launch_options)
        admin_context = admin_browser.new_context(viewport={"width": 1280, "height": 800})
        guest_context = guest_browser.new_context(viewport={"width": 1280, "height": 800})
        admin = admin_context.new_page()
        public = guest_context.new_page()

        admin.goto(WEB_BASE)
        admin.get_by_role("button", name="Area Riservata").click()
        admin.get_by_placeholder("Incolla il token JWT di collaudo...").fill(ADMIN_TOKEN)
        admin.get_by_role("button", name="Valida e accedi").click()
        expect(admin.get_by_role("button", name="Votazioni", exact=True)).to_be_visible(timeout=15000)
        checkpoint("admin authenticated")

        admin.get_by_role("button", name="Votazioni", exact=True).click()
        expect(admin.get_by_text("Gestione Votazioni e Sondaggi")).to_be_visible()
        admin.get_by_role("button", name="Nuova Votazione").click()
        dialog = admin.get_by_role("dialog", name="Nuova Votazione")
        expect(dialog).to_be_visible()

        # Admin layout/modal must remain usable at the required 390px viewport.
        admin.set_viewport_size({"width": 390, "height": 844})
        dialog_box = dialog.bounding_box()
        assert dialog_box is not None, "admin dialog has no layout box at 390px"
        assert dialog_box["width"] <= 390, f"admin dialog overflow at 390px: {dialog_box['width']}px"
        admin_overflow = admin.evaluate(
            "document.documentElement.scrollWidth - document.documentElement.clientWidth"
        )
        assert admin_overflow <= 1, f"admin horizontal overflow at 390px: {admin_overflow}px"
        admin.set_viewport_size({"width": 1280, "height": 800})
        checkpoint(f"admin modal 390px overflow={admin_overflow}px")

        dialog.get_by_placeholder("Es. Miglior prestazione del girone d'andata").fill(title)
        dialog.get_by_role("button", name="Crea Bozza").click()
        expect(admin.get_by_role("heading", name=title)).to_be_visible(timeout=10000)
        checkpoint("poll draft created")

        admin.get_by_role("button", name=re.compile(r"Gestisci Candidati \(0\)")).click()
        candidates = admin.get_by_role("dialog", name="Seleziona Candidati")
        expect(candidates).to_be_visible()
        candidates.get_by_role("checkbox", name="Mario Rossi").check()
        candidates.get_by_role("checkbox", name="Luigi Bianchi").check()
        candidates.get_by_role("button", name="Conferma Candidati").click()
        expect(admin.get_by_role("button", name=re.compile(r"Gestisci Candidati \(2\)"))).to_be_visible()
        checkpoint("candidates set")

        admin.get_by_role("button", name="Apri Votazione").click()
        open_dialog = admin.get_by_role("dialog", name="Apri Votazione al Pubblico")
        expect(open_dialog).to_be_visible()
        open_dialog.get_by_role("button", name="Conferma e Apri").click()
        expect(admin.get_by_text("Votazione aperta al pubblico!")).to_be_visible(timeout=10000)
        checkpoint("poll opened")

        # Guest public page, same browser context: cookie mp_voter will be issued by HTTP.
        def open_public_poll() -> None:
            public.goto(WEB_BASE)
            with public.expect_response(
                lambda response: "/api/v1/public/polls" in response.url
                and response.request.method == "GET"
            ):
                public.get_by_role("button", name="Votazioni", exact=True).click()
            tab = public.get_by_role("button", name=title, exact=True)
            if tab.count():
                tab.first.click()
            expect(public.get_by_role("heading", name=title)).to_be_visible(timeout=10000)

        open_public_poll()
        checkpoint("public poll detail loaded")
        assert "%" not in public.locator("body").inner_text(), "percentages leaked while poll open"
        assert "Vincitore Ufficiale" not in public.locator("body").inner_text(), "winners leaked while poll open"

        # Native radio group keyboard semantics: ArrowDown/ArrowUp move the selection.
        mario = public.get_by_role("radio", name="Vota Mario Rossi")
        luigi = public.get_by_role("radio", name="Vota Luigi Bianchi")
        mario.focus()
        public.keyboard.press("ArrowDown")
        expect(luigi).to_be_checked()
        public.keyboard.press("ArrowUp")
        expect(mario).to_be_checked()
        checkpoint("candidate radio keyboard navigation passed")

        mario.check()
        public.get_by_role("button", name="Conferma Voto").click()
        expect(public.get_by_text(re.compile("Il tuo voto è stato registrato"))).to_be_visible()
        checkpoint("first vote accepted")

        cookies = guest_context.cookies(WEB_BASE)
        voter_cookie = next((cookie for cookie in cookies if cookie["name"] == "mp_voter"), None)
        assert voter_cookie is not None, "mp_voter cookie was not issued"
        assert voter_cookie["httpOnly"] is True, voter_cookie
        assert voter_cookie.get("sameSite", "").lower() in {"lax", "lax "}, voter_cookie
        checkpoint("mp_voter httpOnly cookie issued")

        # Same browser/cookie, second vote must be rejected by PostgreSQL uniqueness.
        open_public_poll()
        public.get_by_role("radio", name="Vota Mario Rossi").check()
        public.get_by_role("button", name="Conferma Voto").click()
        expect(public.get_by_text(re.compile("Hai già espresso il tuo voto"))).to_be_visible(timeout=10000)
        checkpoint("second vote rejected")

        # Close: public must still not see percentages or standings.
        admin.on("dialog", lambda dialog_handle: dialog_handle.accept())
        admin.get_by_role("button", name="Chiudi Votazione").click()
        expect(admin.get_by_text("Votazione chiusa con successo.")).to_be_visible(timeout=10000)
        checkpoint("poll closed")

        open_public_poll()
        expect(public.get_by_text("Votazione Chiusa")).to_be_visible(timeout=10000)
        assert "%" not in public.locator("body").inner_text(), "percentages leaked before announcement"
        assert "Vincitore Ufficiale" not in public.locator("body").inner_text(), "winners leaked before announcement"
        checkpoint("pre-announcement zero-leak check passed")

        # Announce manually, then and only then expose results.
        admin.get_by_role("button", name="Annuncia Vincitori").click()
        announce = admin.get_by_role("dialog", name="Annuncia Vincitore/i")
        expect(announce).to_be_visible()
        announce.get_by_role("checkbox", name=re.compile("Mario Rossi")).check()
        announce.get_by_role("button", name="Pubblica Annuncio").click()
        expect(admin.get_by_text("Vincitori annunciati pubblicamente!")).to_be_visible(timeout=10000)
        checkpoint("winners announced")

        open_public_poll()
        expect(public.get_by_text("Risultati Ufficiali")).to_be_visible(timeout=10000)
        expect(public.get_by_text("100% (1 voto)")).to_be_visible()
        expect(public.get_by_text("Vincitore Ufficiale")).to_be_visible()
        expect(public.get_by_text("1 voto complessivo")).to_be_visible()
        checkpoint("post-announcement results visible")

        # 390px mobile check: no horizontal overflow on the public results page.
        public.set_viewport_size({"width": 390, "height": 844})
        expect(public.get_by_text("Risultati Ufficiali")).to_be_visible(timeout=10000)
        overflow = public.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
        assert overflow <= 1, f"horizontal overflow at 390px: {overflow}px"

        SCREENSHOT.parent.mkdir(parents=True, exist_ok=True)
        public.screenshot(path=str(SCREENSHOT), full_page=True)
        checkpoint(f"mobile 390px overflow={overflow}px screenshot saved")

        admin_context.close()
        guest_context.close()
        admin_browser.close()
        guest_browser.close()

    print(json.dumps({
        "status": "PASS",
        "title": title,
        "cookie": "mp_voter issued",
        "second_vote": "409 poll_already_voted",
        "pre_announcement_leak": "none",
        "post_announcement_results": "100% (1 voto)",
        "mobile_390_overflow_px": overflow,
        "screenshot": str(SCREENSHOT),
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:  # noqa: BLE001 - operator-facing evidence script
        print(f"E2E_FAILED: {error}", file=sys.stderr)
        raise
