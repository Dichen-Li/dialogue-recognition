"""Exercise real HTTP on loopback, or the same request handler in a bind-denied sandbox."""

import base64
import hashlib
import http.client
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from urllib.parse import quote

from docx import Document
from docx.oxml.ns import qn

from app import cli, engine, export, importer, media, server


FAKE = r"""
import json, os, sys, time
from pathlib import Path
d = Path(sys.argv[1])
title = json.loads((d / "meta.json").read_text())["title"]
def write(name, value):
    temp = d / (name + ".tmp")
    temp.write_text(json.dumps(value))
    temp.replace(d / (name + ".json"))
with (d.parent / "order").open("a") as f:
    print(title, file=f)
print("fake", flush=True)
write("progress", dict(state="running", percent=12, pid=os.getpid(), message="转写中"))
if title == "crash" and not (d / "allow").exists():
    os._exit(3)
if title == "error" and not (d / "allow").exists():
    write("progress",dict(state="error", error="格式错误"))
    time.sleep(.3)   # A real engine also takes a moment to quit.
    sys.exit(1)
deadline = time.monotonic() + 10
while title == "wait" and d.exists() and not (d / "allow").exists() and time.monotonic() < deadline:
    time.sleep(.01)
(d / "play.m4a").write_bytes(b"0123456789")
segments = [
    dict(id=i, start=a, end=b, speaker=sp, text=t, uncertain=i==1)
    for i,(a,b,sp,t) in enumerate([
        (0,1,"S1","你好"),(1,2,"S2","世界"),(2,4,"S2","now"),
        (7,13,"S1","这是一段需要在逗号处拆开的很长的测试文字，" * 3)
    ])
]
write("result", dict(version=1, duration=13, speakers=[dict(id="S1",seconds=7),
    dict(id="S2",seconds=3)], segments=segments,warnings=[],stats={}))
write("progress",dict(state="done",percent=100))
"""

LIVE = """
import json, sys, time
print(json.dumps(dict(line=dict(start=0,end=1,text="你好"),draft=" ".join(sys.argv[2:3] + sys.argv[4:]))),flush=True)
time.sleep(30)
"""

COMMAND = [sys.executable, "-B", "-c", FAKE]
API = "/api/jobs"
AUTH = {"X-Requested-With": "transcriber"}


class MemorySocket:
    """BaseHTTPRequestHandler socket substitute, also usable for truncated requests."""

    def __init__(self, data):
        self.data = data
        self.sent = io.BytesIO()

    def settimeout(self, timeout):
        pass

    def makefile(self, mode, *args):
        return io.BytesIO(self.data)

    def sendall(self, data):
        self.sent.write(data)


class Web(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "jobs"
        self.trash = Path(temp.name) / "trash"
        self.start()
        self.addCleanup(self.stop)

    def start(self):
        try:
            self.http = server.Server(0, self.root, COMMAND, self.trash)
        except PermissionError:
            self.http = SimpleNamespace(server_port=8756, jobs=server.Jobs(self.root, COMMAND, self.trash))
            self.thread = None
        else:
            self.thread = threading.Thread(target=self.http.serve_forever, args=(.01,))
            self.thread.start()
        self.port = self.http.server_port
        self.host = f"127.0.0.1:{self.port}"

    def stop(self):
        if self.thread:
            self.http.shutdown()
            self.thread.join()
            self.http.server_close()
        else:
            self.http.jobs.stop()

    def request(self, method, path, body=b"", headers=None, status=200, memory=False):
        headers = {"Host": self.host, "Content-Length": str(len(body)), **(headers or {})}
        if self.thread and not memory:
            conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=6)
            self.addCleanup(conn.close)
            conn.request(method, path, body, headers)
            response = conn.getresponse()
        else:
            head = [f"{method} {path} HTTP/1.1", *(f"{k}: {v}" for k,v in headers.items()), "", ""]
            sock = MemorySocket("\r\n".join(head).encode() + body)
            server.Handler(sock, ("127.0.0.1", 1), self.http)
            response = http.client.HTTPResponse(MemorySocket(sock.sent.getvalue()), method=method)
            response.begin()
        payload = response.read()
        self.assertEqual(response.status, status, (path, payload[:300]))
        if payload and response.headers.get_content_type() == "application/json":
            payload = json.loads(payload)
        return payload, response.headers

    def get(self, path):
        return self.request("GET",path)[0]

    def upload(self, name="录音", body=b"abc"):
        headers = {**AUTH, "X-Filename": quote(name + ".M4A"),
                   "X-Hotwords": quote("小张, 小王\nApple，小王")}
        meta = self.request("POST", API, body, headers, 201)[0]
        return API + "/" + meta["id"]

    def folder(self, path):
        return self.root / path.split("/")[-1]

    def wait(self, path, state="done"):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            job = self.get(path)
            if job["progress"]["state"] == state:
                if state == "running" and not job["progress"].get("pid"):
                    time.sleep(.01)
                    continue
                if state == "running" or self.folder(path) != self.http.jobs.active:
                    return job
            time.sleep(.015)
        self.fail(f"Expected {state}, got {job['progress']}")

    def test_streamed_upload_and_partial_cleanup(self):
        raw = b"abc" * server.BLOCK + b"x"
        path = self.upload("../../录音", raw)
        folder = self.folder(path)
        self.assertEqual((folder / "source.m4a").read_bytes(),raw)
        meta = self.wait(path)["meta"]
        self.assertEqual(meta["filename"], "录音.M4A")
        self.assertEqual(meta["hotwords"], ["小张","小王","Apple"])
        self.assertEqual(len(self.get(API)), 1)
        self.assertIn("fake", (folder / "engine.log").read_text())
        before = set(self.root.iterdir())
        self.request("POST",API,b"truncated",
                     {**AUTH, "Content-Length":str(5 * 1024**3), "X-Filename":"a.wav"},400,True)
        self.assertEqual(set(self.root.iterdir()),before)
        calls = []

        class Probe(io.BytesIO):
            def read(self, n):
                calls.append(n)
                return super().read(n)

        with self.assertRaises(server.Problem):
            self.http.jobs.upload(Probe(raw), len(raw)+1, "big.wav", [])
        self.assertEqual(max(calls), server.BLOCK)
        self.assertGreater(len(calls), 3)
        self.assertEqual(set(self.root.iterdir()),before)

    def test_security_and_page(self):
        self.assertEqual(self.get("/api/ping"),dict(server.IDENTITY,busy=False,recording=False))
        if self.thread:
            self.assertTrue(server.ours(self.port))
        self.assertEqual(self.request("GET","/api/ping",headers={"Host":f"localhost:{self.port}"})[0],
                         dict(server.IDENTITY,busy=False,recording=False))
        for host in ("example.org","localhost","127.0.0.1:0",self.host+".example"):
            self.request("GET","/",headers={"Host":host},status=403)
        for h in ({},{"X-Requested-With":"other"},{**AUTH,"Origin":"null"},
                  {**AUTH,"Origin":"http://example.org"},{**AUTH,"Origin":"http://localhost:0"}):
            self.request("POST",API,b"foo",h,403)
        for p in ("/../app/server.py","/static/../engine.py",API+"/..",API+"/%2e%2e/audio",
                  API+"/20260202-220000-abcd/../audio",API+"/x%2fy"):
            self.request("GET",p,status=404)
            self.request("DELETE",p,headers=AUTH,status=404)
        for path in ("/","/static/app.js","/static/style.css"):
            content = self.get(path).decode()
            self.assertNotRegex(content, r"https?://|innerHTML")
        self.assertIn("Choose files", self.get("/").decode())
        self.request("POST",API,b"a",{**AUTH,"Origin":"http://"+self.host,"X-Filename":"a.mp3"},201)

    def test_shutdown_during_upload(self):
        started, closed = threading.Event(), threading.Event()

        class Blocked:
            def read(self, n):
                started.set()
                closed.wait(timeout=5)
                return b""

            def shutdown(self, how):
                closed.set()

        stream = Blocked()
        errors = []

        def upload():
            try:
                self.http.jobs.upload(stream, 5 * 1024**3, "long.wav", [], stream)
            except server.Problem as exc:
                errors.append(exc.status)

        thread = threading.Thread(target=upload)
        thread.start()
        self.assertTrue(started.wait(timeout=2))
        self.assertTrue(any(self.root.glob(".upload-*")))
        self.http.jobs.stop()
        thread.join()
        self.assertTrue(closed.is_set())
        self.assertEqual(errors, [400])
        self.assertEqual(list(self.root.iterdir()), [])

    def test_custom_order(self):
        ids = [self.upload().rsplit("/", 1)[1] for _ in range(3)]
        places = lambda: {job["id"]: job["place"] for job in self.get(API)}
        self.assertEqual(places(), dict.fromkeys(ids))
        order = [ids[1], ids[2], ids[1], "20200101-000000-gone"]   # Twice, and one that is no longer there.
        self.request("POST", "/api/order", json.dumps(order).encode(), AUTH)
        self.assertEqual(places(), {ids[0]: None, ids[1]: 0, ids[2]: 1})
        for wrong in ({"a": 1}, [1], ["../x"], "x"):
            self.request("POST", "/api/order", json.dumps(wrong).encode(), AUTH, status=400)
        self.request("POST", "/api/order", b"[]", status=403)
        self.assertEqual(places()[ids[2]], 1)
        for damaged in ("{", "5", "[[]]"):
            (self.root / "order.json").write_text(damaged)
            self.assertEqual(places(), dict.fromkeys(ids))

    def test_audio_ranges(self):
        path = self.upload()
        self.wait(path)
        audio = path + "/audio"
        self.assertEqual(self.get(audio), b"0123456789")
        for value, result, interval in (("0-0",b"0","0-0"), ("3-6",b"3456","3-6"),
                ("8-",b"89","8-9"), ("-3",b"789","7-9"), ("9-33",b"9","9-9"),
                ("-30",b"0123456789","0-9")):
            for method in ("HEAD","GET"):
                body, h = self.request(method,audio,headers={"Range":"bytes="+value},status=206)
                self.assertEqual(body, result if method == "GET" else b"")
                self.assertEqual(h["Accept-Ranges"], "bytes")
                self.assertEqual(h["Content-Length"],str(len(result)))
                self.assertEqual(h["Content-Range"],"bytes "+interval+"/10")
        for value in ("9-8","-0","10-","","invalid"):
            body,h = self.request("GET",audio,headers={"Range":"bytes="+value},status=416)
            self.assertEqual(h["Content-Range"],"bytes */10")
            self.assertEqual(body,b"")
        self.assertEqual(self.request("HEAD",audio)[1]["Content-Length"],"10")

    def test_edits_merge_and_export(self):
        path = self.upload()
        self.wait(path)
        original = (self.folder(path) / "result.json").read_bytes()

        def edit(obj,status=200):
            self.request("PUT",path+"/edits",json.dumps(obj).encode(),AUTH,status)

        edit({"names":{"S1":"小李"},"segments":{"1":{"text":"世界 AI"}}})
        edit({"names":{"S2":"小李"},"segments":{"2":{"speaker":"S1"}}})
        for bad in ({"names":{"S9":"a"}},{"segments":{"1":{"speaker":"S0"}}},
                    {"segments":{"-1":{"text":"wrong"}}},{"names":{"S1":"\x00"}}):
            edit(bad,400)
        result = self.get(path)["result"]
        self.assertEqual(result["paragraphs"][0]["ids"],[0,1,2])
        self.assertEqual(len(result["paragraphs"]),2)
        self.assertEqual(result["segments"][2]["speaker"],"S1")
        self.assertEqual((self.folder(path) / "result.json").read_bytes(),original)
        for fmt in ("docx","txt","md","srt"):
            content, h = self.request("GET",path+"/export?format="+fmt)
            self.assertIn("filename*=UTF-8''"+quote("录音."+fmt), h["Content-Disposition"])
            if fmt == "docx":
                doc = Document(io.BytesIO(content))
                text = "\n".join(p.text for p in doc.paragraphs)
                self.assertEqual(doc.paragraphs[0].text,"录音")
                self.assertIn("00:00:13",doc.paragraphs[1].text)
                self.assertEqual(doc.paragraphs[1].text.count("小李"),1)
                self.assertTrue(doc.paragraphs[2].runs[0].bold)
                self.assertIsNotNone(doc.paragraphs[2].runs[1].font.color.rgb)
                self.assertTrue(doc.styles["Normal"].element.rPr.rFonts.get(qn("w:eastAsia")))
            else:
                text = content.decode()
            self.assertNotIn("uncertain",text)
            if fmt == "srt":
                self.assertIn("小李：世界 AI",text)
                self.assertIn("00:00:07,000 --> 00:00:09,000",text)
                self.assertIn("00:00:11,000 --> 00:00:13,000",text)
            else:
                self.assertIn("你好世界 AI now",text)
                self.assertIn("[00:00:07]",text)
        edit({"segments":{"1":{"text":"<script>**a**"}}})
        md = self.get(path+"/export?format=md").decode()
        self.assertIn(r"&lt;script&gt;\*\*a\*\*",md)
        self.request("GET",path+"/export?format=pdf",status=400)

    def bring_back(self, name, content, recording="录音.m4a"):
        head = dict(AUTH, **{"X-Filename": quote(name)})
        token = self.request("POST","/api/import",content,head,201)[0]["token"]
        head = dict(AUTH, **{"X-Filename": quote(recording), "X-Transcript": token})
        return API + "/" + self.request("POST",API,b"sound",head,201)[0]["id"]

    def test_recognize_again_keeps_every_version(self):
        path = self.upload()
        self.wait(path)
        folder = self.folder(path)
        post = lambda action, body, status=200: self.request("POST", path + action, json.dumps(body).encode(), AUTH, status)
        self.assertEqual(self.get(path)["versions"], [])
        self.request("PUT", path + "/edits", json.dumps({"names": {"S1": "小李", "S2": "小李"}}).encode(), AUTH)
        for wrong in ({"voices": 0}, {"voices": 21}, {"voices": "2"}, {"voices": True}, {"words": 5}, []):
            post("/again", wrong, 400)
        self.request("POST", path + "/again", b"{}", status=403)
        self.assertFalse((folder / "versions").exists())

        post("/again", {"voices": 3, "words": "新词"})
        job = self.wait(path)
        self.assertEqual((job["meta"]["voices"], job["meta"]["hotwords"]), (3, ["新词"]))
        self.assertEqual([s["name"] for s in job["result"]["speakers"]], ["Speaker 1", "Speaker 2"])   # No old edits.
        new, old = job["versions"]
        self.assertEqual((new["current"], new["people"], old["current"], old["people"]), (True, 2, False, 1))

        post("/version", {"id": old["id"]})
        job = self.get(path)
        self.assertEqual({s["name"] for s in job["result"]["speakers"]}, {"小李"})
        self.assertEqual((job["meta"].get("voices"), job["meta"]["hotwords"]), (None, ["小张", "小王", "Apple"]))
        self.assertEqual([(v["id"], v["current"]) for v in job["versions"]], [(new["id"], False), (old["id"], True)])
        for wrong in ({}, {"id": old["id"]}, {"id": "../../x"}, {"id": "5"}):
            post("/version", wrong, 404)
        post("/version", {"id": new["id"]})
        self.assertEqual(len(self.get(path)["result"]["speakers"]), 2)
        self.assertFalse((folder / "edits.json").exists())
        self.assertEqual([p.name for p in folder.glob(".version-*")], [])

    def test_number_of_people_from_the_start_and_later(self):
        post = lambda path, body, status=200: self.request("POST", path + "/voices", json.dumps(body).encode(), AUTH, status)
        head = {**AUTH, "X-Filename": "a.m4a", "X-Voices": "2"}
        path = API + "/" + self.request("POST", API, b"abc", head, 201)[0]["id"]
        self.assertEqual(self.wait(path)["meta"]["voices"], 2)
        for wrong in ("21", "-1", "x"):
            self.request("POST", API, b"abc", {**head, "X-Voices": wrong}, 400)
        post(path, {"voices": 2})   # Nothing new, so nothing happens.
        self.assertEqual(self.get(path)["versions"], [])
        post(path, {"voices": 3})
        self.assertEqual((self.wait(path)["meta"]["voices"], len(self.get(path)["versions"])), (3, 2))

        runs = lambda: (self.root / "order").read_text().split().count("wait")
        path = self.upload("wait")
        later = self.upload("later")
        self.wait(path, "running")
        post(later, {"voices": 4})
        for number in (2, 3, None, 5):   # Each time it starts over, with no end of tries.
            before = runs()
            post(path, {"voices": number})
            deadline = time.monotonic() + 5
            while runs() == before and time.monotonic() < deadline:
                time.sleep(.01)
            self.assertEqual(runs(), before + 1)
            self.assertIn(self.get(path)["progress"]["state"], ("running", "queued"))
        (self.folder(path) / "allow").touch()
        job = self.wait(path)
        self.assertEqual((job["meta"]["voices"], job["versions"]), (5, []))
        self.assertEqual(self.wait(later)["meta"]["voices"], 4)

    def test_change_date(self):
        paths = [self.upload(name) for name in ("one", "two")]
        put = lambda path, body, status=200: self.request("PUT", path + "/edits", json.dumps(body).encode(), AUTH, status)
        for path in paths:
            self.wait(path)
        put(paths[1], {"created": 1e12})
        meta = self.get(paths[1])["meta"]
        self.assertEqual(server.datetime.fromisoformat(meta["created"]).timestamp(), 1e9)
        self.assertEqual([item["title"] for item in self.get(API)], ["one", "two"])
        put(paths[0], {"created": 0, "title": "first"})
        self.assertEqual([item["title"] for item in self.get(API)], ["two", "first"])
        for wrong in (None, "2026", True, -1, 1e20):
            put(paths[0], {"created": wrong}, 400)

    def test_recognize_again_canceled_failed_or_imported(self):
        post = lambda path, action, body, status=200: self.request("POST", path + action, json.dumps(body).encode(), AUTH, status)
        for title, state in (("wait", "running"), ("error", "error")):
            path = self.upload("x")
            self.wait(path)
            self.request("PUT", path + "/edits", json.dumps({"names": {"S1": "小李"}, "title": title}).encode(), AUTH)
            before = (self.folder(path) / "result.json").read_bytes()
            post(path, "/again", {"voices": 2})
            job = self.wait(path, state)
            self.assertIsNone(job["result"])
            post(path, "/again", {}, 409)
            if state == "running":
                post(path, "/version", {"id": job["meta"]["again"]}, 409)
                post(path, "/cancel", {})
            else:
                post(path, "/version", {"id": job["meta"]["again"]})
            job = self.get(path)
            self.assertEqual((job["progress"]["state"], job["versions"]), ("done", []))
            self.assertEqual(job["result"]["speakers"][0]["name"], "小李")
            self.assertEqual((self.folder(path) / "result.json").read_bytes(), before)
            self.assertNotIn("again", job["meta"])

        path = self.upload("gone")
        self.wait(path)
        next(self.folder(path).glob("source.*")).unlink()
        post(path, "/again", {}, 409)
        self.assertEqual(self.get(path)["progress"]["state"], "done")

    def test_listening_file_round_trip(self):
        path = self.upload()
        self.wait(path)
        nasty = "</script><script>alert(1)</script>&amp;\u2028 AI"
        patch = {"names":{"S1":"小李"},"segments":{"1":{"text":nasty}},"title":"周会"}
        self.request("PUT",path+"/edits",json.dumps(patch).encode(),AUTH)
        page, h = self.request("GET",path+"/export?format=html")
        # The file name follows the recording, not the edited title.
        self.assertIn(quote("录音.html"),h["Content-Disposition"])
        self.assertEqual(page.decode().count("</script>"),2)
        script = page.decode().rsplit("<script>",1)[1].split("</script>")[0]
        digest = base64.b64encode(hashlib.sha256(script.encode()).digest()).decode()
        self.assertIn("script-src 'sha256-" + digest + "'",page.decode())
        before = self.get(path)
        self.assertEqual(before["meta"]["title"],"周会")
        parsed, names = importer.parse("录音.html",page)
        keep = lambda r: [[s[k] for k in ("id","start","end","speaker","text","uncertain")] for s in r["segments"]]
        self.assertEqual(keep(parsed),keep(before["result"]))
        self.assertEqual(names,{"S1":"小李"})

        again = self.bring_back("录音.html",page)
        job = self.wait(again,"error")   # "sound" is not a recording, so only conversion fails
        self.assertTrue(job["meta"]["imported"])
        self.assertEqual(keep(json.loads((self.folder(again)/"result.json").read_text())),keep(parsed))
        self.assertEqual((self.root/"order").read_text().splitlines(),["录音"])  # never transcribed again

    def media(self, name, *args):
        path = self.root.parent / name
        subprocess.run([engine.binary("ffmpeg"),"-v","error","-y","-f","lavfi","-i","sine=frequency=300:duration=13",
                        *args,path],check=True)
        return path

    def single_file(self, path):
        while not self.request("POST",path+"/package",headers=AUTH)[0]["ready"]:
            pass
        return self.request("GET",path+"/export?format=mp4")

    def test_single_file_round_trip(self):
        video = ("-f","lavfi","-i","testsrc=s=320x240:r=5:d=13","-c:v","libx264","-pix_fmt","yuv420p")
        for name, args, sound, width in (("a.m4a",("-c:a","aac"),"aac",1280),("b.wav",(),"aac",1280),
                                         ("c.mp3",("-c:a","libmp3lame"),"mp3",1280),("d.mkv",(*video,"-c:a","aac"),"aac",320)):
            with self.subTest(name):
                path = API + "/" + self.request("POST",API,self.media(name,*args).read_bytes(),
                                                {**AUTH,"X-Filename":name},201)[0]["id"]
                self.assertNotIn("imported",self.wait(path)["meta"])
                self.request("GET",path+"/export?format=mp4",status=409)
                patch = {"names":{"S1":"小李"},"segments":{"1":{"text":"</script> AI & “引号”"}},"title":"周会"}
                self.request("PUT",path+"/edits",json.dumps(patch).encode(),AUTH)
                body, h = self.single_file(path)
                self.assertIn(quote("周会.mp4"),h["Content-Disposition"])
                self.assertFalse(list(self.root.glob(".export-*")))
                out = self.root.parent / "out.mp4"
                out.write_bytes(body)
                info = media.probe(out)
                streams = {s["codec_type"]:s for s in info["streams"]}
                self.assertEqual((streams["audio"]["codec_name"],streams["video"]["width"],
                                  streams["subtitle"]["codec_name"]),(sound,width,"mov_text"))
                self.assertAlmostEqual(media.length(info),13,delta=.3)
                before = self.get(path)["result"]
                orders = (self.root/"order").read_text()
                back = self.wait(API + "/" + self.request("POST",API,body,{**AUTH,"X-Filename":quote("周会.mp4")},201)[0]["id"])
                self.assertTrue(back["meta"]["imported"])
                keep = lambda r: [[s[k] for k in ("start","end","speaker","text","uncertain")] for s in r["segments"]]
                self.assertEqual(keep(back["result"]),keep(before))
                self.assertEqual(back["result"]["speakers"][0]["name"],"小李")
                self.assertEqual(back["result"]["warnings"],[])
                play = media.probe(self.folder(API + "/" + back["meta"]["id"])/"play.m4a")
                self.assertAlmostEqual(media.length(play),13,delta=.3)
                self.assertEqual([s["codec_name"] for s in play["streams"]],["aac"])
                self.assertEqual((self.root/"order").read_text(),orders)   # never transcribed again

    def test_subtitles_inside_any_recording(self):
        srt = self.root.parent / "s.srt"
        srt.write_text("1\n00:00:01,000 --> 00:00:02,000\n小李：你好。\n\n2\n00:00:02,000 --> 00:00:03,000\nAnn：fine\n")
        add = ("-i",str(srt),"-map","0:a","-map","1:s")
        for name, codec in (("a.mkv","srt"),("b.mkv","ass"),("c.mp4","mov_text")):
            with self.subTest(name):
                result, names = importer.embedded(self.media(name,*add,"-c:s",codec))
                self.assertEqual([s["text"] for s in result["segments"]],["你好。","fine"])
                self.assertEqual(names,{"S1":"小李","S2":"Ann"})
        self.assertIsNone(importer.embedded(self.media("plain.m4a")))
        # A damaged or forged snapshot is ignored; the ordinary subtitles still work.
        with (self.root.parent/"c.mp4").open("ab") as f:
            f.write((24 + 5).to_bytes(4) + media.BOX + b"{bad}")
        self.assertEqual(len(importer.embedded(self.root.parent/"c.mp4")[0]["segments"]),2)
        with (self.root.parent/"plain.m4a").open("ab") as f:
            f.write((2**31).to_bytes(4) + media.BOX)
        self.assertIsNone(importer.embedded(self.root.parent/"plain.m4a"))

    def test_command_line(self):
        if not self.thread:
            self.skipTest("needs a loopback server")
        folder = self.root.parent / "in"
        folder.mkdir()
        for name in ("one.m4a","two words.wav"):
            self.media("in/" + name)
        (folder/"bad.mp3").write_bytes(b"not audio")
        (folder/"notes.txt").write_text("x")
        client, said = cli.Client(self.port), []
        files = cli.collect([folder,folder/"one.m4a"])
        self.assertEqual([f.name for f in files],["bad.mp3","one.m4a","two words.wav"])
        go = lambda files, **k: cli.run(client,files,["mp4","srt"],jobs=self.root,say=said.append,**k)
        opened = []
        self.assertEqual(go(files[1:],started=lambda: opened.append(1)),0)
        self.assertEqual(opened,[1])   # The window opens once per command, not per recording.
        self.assertEqual(sorted(p.name for p in folder.iterdir()),
                         ["bad.mp3","notes.txt","one.m4a","one.mp4","one.srt","two words.mp4","two words.srt","two words.wav"])
        self.assertEqual(len(importer.embedded(folder/"one.mp4")[0]["segments"]),4)
        # Our own exports are not picked up from a folder, and existing results are kept.
        self.assertEqual(cli.collect([folder]),files)
        (folder/"one.srt").write_text("mine")
        self.assertEqual(go(files[1:2]),0)
        self.assertEqual((folder/"one.srt").read_text(),"mine")
        # Names given in the app reach the files without transcribing again.
        job = next(j for j in self.get(API) if j["title"] == "one")
        self.request("PUT",API + "/" + job["id"] + "/edits",json.dumps({"names":{"S1":"小李"}}).encode(),AUTH)
        orders = (self.root/"order").read_text()
        self.assertEqual(go(files[1:2],overwrite=True),0)
        self.assertIn("小李",(folder/"one.srt").read_text())
        self.assertEqual((self.root/"order").read_text(),orders)
        # With a number of speakers it was not recognized with before, it is done once more, and only once.
        for _ in range(2):
            self.assertEqual(go(files[1:2],overwrite=True,speakers=3),0)
        found = self.get(API + "/" + job["id"])
        self.assertEqual((found["meta"]["voices"],len(found["versions"])),(3,2))
        # A failing file is reported and the next one still runs.
        out = self.root.parent / "out"
        out.mkdir()
        self.assertEqual(go(files,folder=out),1)
        self.assertEqual(len(list(out.glob("*.mp4"))),2)
        self.assertFalse(list(out.glob(".*")))
        self.assertEqual(cli.target(folder/"v.mp4",None,"mp4").name,"v subtitled.mp4")
        with self.assertRaises(cli.Failure):
            cli.collect([folder/"missing.m4a"])

    def test_progress_bar(self):
        self.assertEqual(cli.bar(50,"Transcribing",240,100),"  " + "━"*20 + " "*20 + "  50%  4:00  Transcribing")
        self.assertEqual(cli.bar(50,"Transcribing",3725,100,True),
                         "  \033[32m" + "━"*20 + "\033[90m" + "━"*20 + "\033[0m  50% 1:02:05  Transcribing")
        self.assertIn("╸",cli.bar(51.3,"Transcribing",30,100))
        self.assertTrue(cli.bar(None,"Waiting",None,100).endswith("   0%  -:--  Waiting"))
        self.assertTrue(cli.bar(140,"Done",0,100).startswith("  " + "━"*40 + " 100%"))
        self.assertTrue(cli.bar(5,"Identifying speakers, about 9 s",9,100).endswith("Identifying speakers"))
        for columns in (20,40,80,200):
            self.assertLess(len(cli.bar(33,"Transcribing part 10 of 61",3600,columns)),columns)

    def until(self, check):
        deadline = time.monotonic() + 8
        while not check():
            self.assertLess(time.monotonic(),deadline)
            time.sleep(.02)

    def test_recording(self):
        self.http.jobs.live = [sys.executable,"-c",LIVE]
        begin = lambda status=201: self.request("POST","/api/record",json.dumps({"rate":16000,"words":"Qwen, MLX"}).encode(),AUTH,status)[0]
        meta = begin()
        self.assertEqual((meta["title"],meta["filename"],meta["hotwords"]),("New Recording","New Recording.m4a",["Qwen","MLX"]))
        begin(409)
        job, sound = API + "/" + meta["id"], bytes(range(256)) * 100
        send = lambda at, data, status=200: self.request("POST",job + "/take",data,{**AUTH,"X-Offset":str(at)},status)[0]
        self.assertEqual(send(0,sound),{"size":25600})
        # A part that is sent again is stored once; a gap is refused.
        self.assertEqual(send(0,sound + sound),{"size":51200})
        send(99999998,sound,400)
        send(51200,b"odd",400)
        self.assertEqual((self.root/meta["id"]/"take.pcm").read_bytes(),sound * 2)
        self.until(lambda: self.get(job + "/live?from=0")["lines"])
        news = self.get(job + "/live?from=0")
        self.assertEqual((news["lines"][0]["text"],news["draft"]),("你好","16000 Qwen MLX"))
        self.assertEqual(self.get(job + "/live?from=1")["lines"],[])
        self.assertTrue(self.get("/api/ping")["recording"])
        self.assertEqual(self.get(job)["progress"]["state"],"recording")
        for method, path in (("DELETE",""),("POST","/cancel"),("POST","/resume")):
            self.request(method,job + path,headers=AUTH,status=409)
        child = self.http.jobs.take.child
        self.request("POST",job + "/stop",headers=AUTH)
        self.assertIsNotNone(child.poll())
        self.request("POST",job + "/stop",headers=AUTH,status=409)
        # The name can be chosen before the transcript is complete, and names the file too.
        self.request("PUT",job + "/edits",json.dumps({"title":"周会"}).encode(),AUTH)
        self.until(lambda: self.get(job)["progress"]["state"] == "done")
        self.assertEqual(self.get(job)["meta"]["filename"],"周会.m4a")
        # Nothing recorded, and a recording that is discarded, both leave the library.
        for action, status, sound in (("stop",409,b"\0" * 100),("discard",200,b"\0" * 64000)):
            job = API + "/" + begin()["id"]
            send(0,sound)
            self.request("POST",job + "/" + action,headers=AUTH,status=status)
            self.assertEqual([j["title"] for j in self.get(API)],["周会"])
        self.assertEqual(len(list(self.trash.iterdir())),2)

    def test_recording_is_never_lost(self):
        self.http.jobs.live = [sys.executable,"-c","raise SystemExit(1)"]
        ask = json.dumps({"rate":16000}).encode()
        def begin():
            job = self.request("POST","/api/record",ask,AUTH,201)[0]["id"]
            self.request("POST",f"{API}/{job}/take",b"\1\2" * 16000,{**AUTH,"X-Offset":"0"})
            return job
        # The page vanished: the next recording ends the first and starts at once.
        first = begin()
        self.http.jobs.take.seen -= 20
        second = begin()
        self.assertEqual(self.get("/api/jobs/" + second)["meta"]["title"],"New Recording 2")
        self.until(lambda: self.get(API + "/" + first)["progress"]["state"] == "done")
        # Or nobody ever comes back.
        self.http.jobs.take.seen -= 200
        self.until(lambda: self.get(API + "/" + second)["progress"]["state"] == "done")
        # The app quit while recording: the next launch transcribes what is there.
        third = begin()
        self.stop()
        self.assertEqual((self.root/third/"take.pcm").stat().st_size,32000)
        self.start()
        self.until(lambda: self.get(API + "/" + third)["progress"]["state"] == "done")

    def test_wave_keeps_time(self):
        # 89 s does not divide evenly into bars; the sound must still begin where it begins.
        sound = self.root / "late.wav"
        subprocess.run([engine.binary("ffmpeg"),"-v","error","-y","-f","lavfi","-i","sine=frequency=300:duration=29",
                        "-af","adelay=60000","-ac","1","-ar","8000",str(sound)],check=True)
        levels = media.loudness(sound)
        first = next(i for i,level in enumerate(levels) if level > 50)
        self.assertAlmostEqual(first / len(levels) * 89,60,delta=.2)

    def test_wave(self):
        path = self.upload()
        self.wait(path)
        play = self.folder(path) / "play.m4a"
        # Four seconds of silence, then four of sound.
        subprocess.run([engine.binary("ffmpeg"),"-v","error","-y","-f","lavfi","-i","sine=frequency=300:duration=4",
                        "-af","adelay=4000","-ac","1",str(play)],check=True)
        self.until(lambda: self.get(path + "/wave")["levels"] is not None)
        wave = self.get(path + "/wave")
        middle = len(wave["levels"]) // 2
        self.assertLess(max(wave["levels"][:middle - 5]),5)
        self.assertGreater(min(wave["levels"][middle + 5:-5]),80)
        # Neighbouring passages of one person are joined; the silence between 4 s and 7 s belongs to nobody.
        self.assertEqual(wave["spans"],[[0,.0769,0],[.0769,.3077,1],[.5385,1,0]])
        # Sound that cannot be read is not tried again and again.
        other = self.upload("other")
        self.wait(other)
        self.until(lambda: self.get(other + "/wave")["levels"] == [])
        self.assertTrue((self.folder(other) / "wave.json").exists())

    def test_import_subtitles(self):
        srt = "\ufeff1\r\n00:00:01,000 --> 00:00:02,000\r\n小李：你好\r\n\r\n2\r\n00:00:02,000 --> 00:00:03,500\r\n小李：world\r\n\r\n3\r\n00:00:04,000 --> 00:00:05,000\r\nAnn: 时间 10:30\r\n"
        parsed, names = importer.parse("a.srt",srt.encode())
        self.assertEqual([(s["start"],s["end"],s["text"]) for s in parsed["segments"]],
                         [(1,3.5,"你好 world"),(4,5,"时间 10:30")])
        self.assertEqual(names,{"S1":"小李","S2":"Ann"})
        parsed, names = importer.parse("a.vtt","WEBVTT\n\n00:01.000 --> 00:02.000\n<v 李雷>你好 <i>world</i></v>\n".encode())
        self.assertEqual((parsed["segments"][0]["text"],names),("你好 world",{"S1":"李雷"}))
        parsed, names = importer.parse("a.srt","1\n00:00:01,000 --> 00:00:02,000\n注意：没有名字\n\n2\n00:00:03,000 --> 00:00:04,000\n第二句\n".encode())
        self.assertEqual((parsed["segments"][0]["text"],names),("注意：没有名字",{}))
        result = dict(speakers=[dict(id="S1",seconds=9)],segments=[dict(id=0,start=0,end=9,speaker="S1",uncertain=False,
                      text="the transformer attention mechanism works remarkably well")])
        back, _ = importer.parse("a.srt",export.render(dict(title="t",filename="t.m4a"),export.prepare(result,{}),"srt"))
        self.assertEqual(back["segments"][0]["text"],result["segments"][0]["text"])

    def test_reject_bad_transcripts(self):
        head = dict(AUTH, **{"X-Filename":"a.html"})
        good = dict(format="transcriber-listen",version=1,duration=2,warnings=[],speakers=[dict(id="S1",name="a")],
                    segments=[dict(start=0,end=1,speaker="S1",text="x",uncertain=False)])
        wrap = lambda d: ('<script type="application/json" id="data">' + json.dumps(d) + "</script>").encode()
        self.assertEqual(len(importer.parse("a.html",wrap(good))[0]["segments"]),1)
        segment = good["segments"][0]
        for bad in (dict(good,format="other"),dict(good,segments=[]),dict(good,duration=float("nan")),
                    dict(good,speakers=[dict(id="../x",name="a")]),dict(good,segments=[dict(segment,speaker="S2")]),
                    dict(good,segments=[dict(segment,start=5)]),dict(good,segments=[dict(segment,text="\x00")]),
                    dict(good,segments="abc"),[]):
            self.request("POST","/api/import",wrap(bad),head,400)
        self.request("POST","/api/import",b"hello",head,400)
        self.request("POST","/api/import",b"hello",{"X-Filename":"a.srt"},403)
        self.request("POST",API,b"sound",dict(head,**{"X-Transcript":"unknown"}),400)

    def test_search_every_recording(self):
        first, second = self.upload("甲"), self.upload("乙")
        self.wait(first); self.wait(second)
        self.request("PUT",first+"/edits",json.dumps({"names":{"S2":"小王"},"segments":{"1":{"text":"Budget (v2)"}}}).encode(),AUTH)
        find = lambda q: self.request("GET","/api/search?q="+quote(q))[0]
        [group] = find("budget (V2)")
        self.assertEqual((group["title"],group["total"],group["hits"][0]["id"],group["hits"][0]["name"]),("甲",1,1,"小王"))
        self.assertEqual({g["title"] for g in find("你好")},{"甲","乙"})
        self.assertEqual([g["title"] for g in find("乙")],["乙"])
        self.assertEqual([g["title"] for g in find("世界")],["乙"])   # the edited text replaces the original
        self.assertEqual(find("没有"),[]); self.assertEqual(find(""),[])
        item = next(j for j in self.request("GET",API)[0] if j["title"] == "甲")
        self.assertEqual((item["duration"],item["people"]),(13,["Speaker 1","小王"]))

    def test_paragraph_duration(self):
        raw = dict(speakers=[dict(id="S1",seconds=78)],segments=[
            dict(id=i,start=i*20,end=(i+1)*20,speaker="S1",text="hello") for i in range(4)])
        prepared = export.prepare(raw,{})
        self.assertEqual(list(export.body(prepared)),[
            ("Speaker 1","[00:00:00]","hello hello hello"),("Speaker 1","[00:01:00]","hello")])

    def test_dead_engine_retry_resume(self):
        path = self.upload("crash")
        job = self.wait(path,"interrupted")
        self.assertEqual(job["progress"]["message"], "Interrupted")
        self.assertEqual((self.root/"order").read_text().splitlines(),["crash"]*2)
        (self.folder(path)/"allow").touch()
        self.request("POST",path+"/resume",headers=AUTH)
        self.wait(path)

    def test_handled_error(self):
        path = self.upload("error")
        self.wait(path,"error")
        self.assertEqual((self.root/"order").read_text().splitlines(),["error"])
        (self.folder(path)/"allow").touch()
        self.request("POST",path+"/resume",headers=AUTH)
        self.wait(path)

    def test_queue_order_cancel_and_trash(self):
        first = self.upload("wait")
        self.wait(first,"running")
        self.request("DELETE",first,headers=AUTH,status=409)
        second,third,last = [self.upload(name) for name in ("second","third","last")]
        self.assertEqual(self.get(third)["progress"]["state"],"queued")
        self.request("POST",last+"/cancel",headers=AUTH)
        self.assertEqual((self.root/"order").read_text().splitlines(),["wait"])
        self.request("POST",first+"/cancel",headers=AUTH)
        self.wait(first,"canceled")
        self.wait(second)
        self.wait(third)
        self.assertEqual((self.root/"order").read_text().splitlines(),["wait","second","third"])
        self.request("DELETE",last,headers=AUTH)
        self.assertFalse(self.folder(last).exists())
        self.assertTrue((self.trash/self.folder(last).name/"source.m4a").exists())

    def test_stop_restart_auto_resume(self):
        path = self.upload("wait")
        self.wait(path,"running")
        canceled = self.upload("canceled")
        self.request("POST",canceled+"/cancel",headers=AUTH)
        child = self.http.jobs.child
        self.stop()
        (self.folder(path)/"allow").touch()
        self.start()
        self.assertIsNotNone(child.poll())
        self.wait(path)
        self.wait(canceled,"canceled")
        self.assertEqual((self.root/"order").read_text().splitlines(),["wait","wait"])


if __name__ == "__main__":
    unittest.main()
