import io
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import numpy as np
import soundfile as sf

from app import engine as e, record


def row(a, b, text="你好", local="S01"):
    return dict(start=a, end=b, text=text, local=local, uncertain=False)


def moss(text, tokens=10):
    return SimpleNamespace(text=text, generation_tokens=tokens)


def qwen(text, truncated=False):
    return SimpleNamespace(text=text, truncated=truncated, chunks=None)


def diar(*turns):
    return dict(segments=turns, exclusive_segments=turns, mode="cpu")


class ParsingTests(unittest.TestCase):
    def test_raw_with_truncated_tail(self):
        rows = e.parse_moss("[0.2][S01] 今天 [1.2]\n[1.4] [S02] discussing ML[3.", 4)
        self.assertEqual(rows[0], row(.2, 1.2, "今天"))
        self.assertEqual(rows[1], dict(row(1.4, 4, "discussing ML", "S02"), uncertain=True))

    def test_missing_end_and_clamping(self):
        rows = e.parse_moss("[-1][S1]甲[2][S2]乙[99]", 5)
        self.assertEqual([(r["start"], r["text"], r["end"]) for r in rows],
                         [(0, "甲", 2), (2, "乙", 5)])
        self.assertTrue(rows[0]["uncertain"])
        self.assertEqual(e.parse_moss("[S01] 没有时间", 2)[0]["text"], "没有时间")
        self.assertEqual(e.parse_moss("Hello", 2)[0]["end"], 2)
        self.assertEqual(e.parse_moss("", 2), [])

    def test_loops(self):
        for phrase in ("这个问题。" * 8, "好吧" * 10, "嗯" * 20, "Let us see! " * 6):
            self.assertTrue(e.has_loop([row(0, 5, phrase)]))
        self.assertTrue(e.has_loop([row(i, i + 1, "对") for i in range(8)]))
        self.assertFalse(e.has_loop([row(0, 1, "对对对"), row(1, 2, "嗯嗯"),
                                     row(2, 8, "yes, yes! 那我们继续。")]))


class TimingTests(unittest.TestCase):
    def test_coreml_failure_retries_cpu_without_importing_native_code(self):
        fake = Mock()
        fake.prepare.side_effect = [RuntimeError(), "prepared"]
        turn = SimpleNamespace(start=0., end=4., speaker="A")
        fake.Pipeline.from_prepared.return_value.diarize_file.return_value = SimpleNamespace(
            segments=[turn], exclusive_segments=[turn])
        with patch.dict("sys.modules", {"speakrs": fake}), patch("sys.stderr", io.StringIO()):
            result = e.diarize(Path("audio.wav"), Mock())
        self.assertEqual(result["mode"], "cpu")
        self.assertEqual(result["exclusive_segments"], [(0., 4., "A")])
        self.assertEqual([c.args for c in fake.prepare.call_args_list], [("coreml",), ("cpu",)])

    def test_plan_longest_pause_and_full_coverage(self):
        turns = [(0, 284, "A"), (286, 300, "A"), (310, 319, "B")]
        for duration in (1 / e.RATE, 300, 320, 321.1, 713.5, 14400.001):
            plan = e.plan_windows(duration, turns, None)
            self.assertEqual(plan[0][0], 0)
            self.assertEqual(plan[-1][1], duration)
            for (a, b), (c, d) in zip(plan, plan[1:]):
                self.assertEqual(b, c)
                self.assertLessEqual(abs(b - a - 300), 20)
                self.assertGreater(d, c)
            if duration > 320:
                self.assertEqual(plan[0][1], 305)

    def test_energy_cut(self):
        samples = np.ones(40 * e.RATE, dtype=np.float32)
        samples[10 * e.RATE + 37:10 * e.RATE + 3237] = 0
        with patch.object(e, "read_audio", return_value=samples) as read:
            plan = e.plan_windows(400, [(0, 400, "A")], None)
        read.assert_called_once_with(None, 280, 320)
        self.assertAlmostEqual(plan[0][1], 290.1 + 37 / e.RATE)

    def test_speech_minus_coverage(self):
        turns = [(0, 7, "A"), (5, 10, "B"), (12, 19, "B"), (22, 30, "A")]
        rows = [row(15, 17), row(4, 6), row(5, 7)]
        self.assertEqual(e.coverage_gaps(1, 26, turns, rows),
                         [(1, 4), (7, 10), (12, 15), (22, 26)])
        self.assertEqual(e.coverage_gaps(0, 30, turns, [row(0, 30)]), [])


class SpeakerTests(unittest.TestCase):
    def test_majority_and_ambiguous_local_evidence(self):
        turns = [(0, 10, "B"), (10, 12.1, "A"), (12.1, 14, "B"),
                 (14, 17, "A"), (16, 18, "B")]
        rows = e.assign_speakers([row(0, 10), row(10, 14), row(14, 18)], turns, [])
        self.assertEqual([r["speaker"] for r in rows], ["B", "B", "A"])
        self.assertEqual([r["uncertain"] for r in rows], [False, True, False])
        # Same local label, independent generation, no strong mapping.
        self.assertEqual(e.assign_speakers([row(10, 14)], turns, [])[0]["speaker"], "A")

    def test_split_only_at_plausible_sentence_end(self):
        turns = [(0, 4, "B"), (4, 8, "A")]
        rows = e.assign_speakers([row(0, 8, "有空吗？有时间。")], turns, turns)
        self.assertEqual([(r["speaker"], r["text"]) for r in rows],
                         [("B", "有空吗？"), ("A", "有时间。")])
        self.assertEqual(rows[0]["end"], rows[1]["start"])
        for text in ("完整的一句话", "好。接下来我们一起讨论模型"):
            rows = e.assign_speakers([row(0, 8, text)], turns, turns)
            self.assertEqual(len(rows), 1)
            self.assertTrue(rows[0]["uncertain"])

    def test_nearest_trivial_and_renumbering(self):
        turns = [(1, 5, "Z"), (6, 7, "T"), (9, 14, "A")]
        rows = e.assign_speakers([row(10, 13), row(0, .5), row(6, 7), row(16, 17),
                                  row(1, 5)], turns, turns)
        self.assertEqual(rows[1]["speaker"], "Z")
        self.assertTrue(rows[3]["uncertain"])
        speakers = e.finalize(rows, turns)
        self.assertEqual([s["id"] for s in speakers], ["S1", "S2"])
        self.assertEqual([r["id"] for r in rows], list(range(5)))
        self.assertEqual([r["speaker"] for r in rows], ["S1", "S1", "S1", "S2", "S2"])
        self.assertTrue(rows[2]["uncertain"])

    def test_people_the_speaker_model_took_for_one(self):
        """Quick turns, partly at once: only the transcription model hears that these are two people."""
        said = "[0.3][S01]一[2.3][2.3][S02]二[4.7][6.5][S01]三[10.4][7.9][S02]四[9.2][10.4][S02]五[11.4]"

        def speakers(same, whole=True, end=12, found=diar((0, 5, "A"), (6.5, 11.4, "A"))):
            model = Mock()
            model.moss.return_value = moss(said)
            model.same_voice.side_effect = same
            part = e.transcribe_window(0, end, found, [], model, whole=whole)
            people = part["people"]
            shown = e.finalize(part["segments"], people, 1) if people else e.finalize(part["segments"], found["segments"])
            self.assertEqual("".join(r["text"] for r in sorted(part["segments"], key=lambda r: r["start"])), "一二三四五")
            return len(shown), "".join(r["speaker"][1] for r in part["segments"]), model.same_voice.call_count

        self.assertEqual(speakers(lambda *_: False), (2, "12122", 1))
        self.assertEqual(speakers(lambda *_: True), (1, "11111", 1))       # One person, split by mistake.
        self.assertEqual(speakers(OSError)[:2], (1, "11111"))               # The check failed: the words stay.
        self.assertEqual(speakers(lambda *_: False, whole=False), (1, "11111", 0))
        both = dict(diar((0, 5, "A"), (6.5, 11.4, "A"), (6.5, 10, "B")), exclusive_segments=[(0, 5, "A"), (6.5, 11.4, "A")])
        self.assertEqual(speakers(None, found=both), (2, "12122", 0))       # Both models heard two people.

    def test_no_second_opinion_when_the_models_agree(self):
        same = Mock()
        turns = [(0, 4, "A"), (4, 8, "B")]
        self.assertIsNone(e.tell_apart([row(0, 4), row(4, 8, local="S02")], turns, 2, same))
        self.assertIsNone(e.tell_apart([row(0, 8), row(8, 12, local="S02")], turns, 1, same))   # No voice at 8 to 12.
        same.assert_not_called()

    def test_a_known_number_of_people(self):
        turns = {None: "AABB", .2: "AABC", .4: "ABCD"}
        find = lambda fa=None, ahc=None: dict(segments=[(i * 10, i * 10 + 9, x) for i, x in enumerate("AAAA" if ahc and not fa else turns[fa])])
        got = lambda n: e.heard(e.closest(find, n, 3)["segments"])
        self.assertEqual([got(n) for n in (2, 3, 4, 7)], [2, 3, 4, 4])
        self.assertEqual(e.heard([(0, 5, "A"), (5, 7, "B")]), 1)

        rows = lambda: e.assign_speakers([row(0, 9), row(10, 19, local="S02"), row(20, 22, local="S03")], people, [])
        people = [(0, 9, "A"), (10, 19, "B"), (20, 22, "C")]
        self.assertEqual(len(e.name_people(rows(), dict(segments=people))), 2)               # Two seconds are too few,
        self.assertEqual(len(e.name_people(rows(), dict(segments=people, voices=3))), 3)     # unless asked for.
        self.assertEqual(len(e.name_people(rows(), dict(segments=people, voices=2))), 2)
        said = [row(0, 9), row(10, 19, local="S02")]
        one = [(0, 19, "A")]
        self.assertEqual(len(e.tell_apart(said, one, 1, None, 2)), 2)   # The number settles it; no voices are compared.
        self.assertIsNone(e.tell_apart(said, one, 1, None, 1))


class RecoveryTests(unittest.TestCase):
    def test_speech_gap_spans_window_boundary_and_resume(self):
        model = Mock()
        model.moss.side_effect = [moss("[0][S1]甲[8]"), moss("[2][S2]乙[10]")]
        model.qwen.return_value = qwen("中间")
        with TemporaryDirectory() as folder:
            args = (Path(folder), [(0, 10), (10, 20)], diar((0, 20, "A")), [], model, Mock())
            rows, *_ = e.transcribe_windows(*args)
            self.assertEqual(e.transcribe_windows(*args)[0], rows)
        model.qwen.assert_called_once_with(8, 12)
        self.assertEqual([s["text"] for s in sorted(rows, key=lambda s: s["start"])],
                         ["甲", "中间", "乙"])

    def test_keep_good_qwen_chunks(self):
        model = Mock()
        model.moss.return_value = moss("")
        model.qwen.side_effect = [SimpleNamespace(chunks=[
            dict(start=0, end=20, text="第一部分", truncated=False),
            dict(start=20, end=40, text="残缺", truncated=True)]),
            qwen("救回一半"), qwen("残缺", True)]
        part = e.transcribe_window(5, 45, diar((5, 45, "A")), [], model)
        self.assertEqual([(s["start"], s["text"]) for s in part["segments"]],
                         [(5, "第一部分"), (25, "救回一半"), (35, e.MISSING)])
        self.assertEqual([w["start"] for w in part["warnings"]], [35])

    def test_split_only_bad_halves_and_recover_leaf(self):
        model = Mock()
        model.moss.side_effect = [moss("[0][S1]截断", e.MAX_TOKENS),
                                  moss("[0][S1]前半[150]"),
                                  moss("[0][S1]" + "长句重复" * 8 + "[150]"),
                                  moss("[0][S1]正常[75]"), moss("", e.MAX_TOKENS)]
        model.qwen.return_value = qwen("补回末段")
        part = e.transcribe_window(300, 600, diar((0, 600, "A")), [], model)
        self.assertEqual(part["retries"], 2)
        model.qwen.assert_called_once_with(525, 600)
        self.assertEqual([(s["start"], s["text"]) for s in part["segments"]],
                         [(300, "前半"), (450, "正常"), (525, "补回末段")])

    def test_gap_only_empty_and_failed_recoveries(self):
        model = Mock()
        model.moss.return_value = moss("[4][S1]保留[6]")
        model.qwen.side_effect = [qwen(""), qwen(""), qwen("补录"), qwen("残缺", True)]
        turns = diar((0, 6, "A"), (8, 13, "A"), (15, 20, "A"), (22, 27, "A"))
        part = e.transcribe_window(0, 30, turns, [], model)
        self.assertEqual([c.args for c in model.qwen.call_args_list],
                         [(0, 4), (8, 13), (15, 20), (22, 27)])
        self.assertEqual([w["start"] for w in part["warnings"]], [8, 22])
        self.assertEqual([r["text"] for r in part["segments"]],
                         ["保留", e.MISSING, "补录", e.MISSING])
        self.assertTrue(part["segments"][-1]["uncertain"])

    def test_exceptions_do_not_abandon_job(self):
        model = Mock()
        model.moss.side_effect = [RuntimeError(), moss("[0][S1]好[5]")]
        model.qwen.side_effect = RuntimeError()
        with TemporaryDirectory() as job, patch("sys.stderr", io.StringIO()):
            rows, warnings, *_ = e.transcribe_windows(
                Path(job), [(0, 5), (5, 10)], diar((0, 10, "A")), [], model, Mock())
        self.assertEqual([s["text"] for s in rows], [e.MISSING, "好"])
        self.assertEqual(len(warnings), 1)


class ResumeTests(unittest.TestCase):
    def test_resume_corruption_and_invalidation(self):
        model = Mock()
        model.moss.side_effect = lambda a, b, words: moss(f"[0][S01]好[{b-a}]")
        with TemporaryDirectory() as folder:
            job = Path(folder)
            plan = [(0, 10), (10, 20), (20, 30)]

            def run(words):
                return e.transcribe_windows(job, plan, diar((0, 30, "A")), words, model, Mock())

            rows, _, stats, _ = run([])
            self.assertEqual(stats["resumed"], 0)
            self.assertEqual(run([])[0], rows)
            self.assertEqual(model.moss.call_count, 3)
            self.assertEqual(model.clear.call_count, 3)
            (job / "windows/0001.json").write_text("{")
            self.assertEqual(run([])[2]["resumed"], 2)
            model.moss.assert_called_with(10, 20, [])
            path = job / "windows/0000.json"
            damaged = json.loads(path.read_text())
            damaged["value"]["segments"] = []
            path.write_text(json.dumps(damaged))
            self.assertEqual(run([])[0], rows)
            self.assertEqual(model.moss.call_count, 5)
            self.assertEqual(run(["MLX"])[2]["resumed"], 0)
            plan[:2] = [(0, 9), (9, 20)]
            self.assertEqual(run(["MLX"])[2]["resumed"], 0)
            self.assertEqual(model.moss.call_count, 11)
            model.qwen.assert_not_called()

    def test_job_contract_and_immutable_result(self):
        with TemporaryDirectory() as folder:
            job = Path(folder)
            (job / "meta.json").write_text('{"hotwords":["MLX"]}')
            (job / "source.bin").touch()
            sf.write(job / "audio.wav", np.zeros(2 * e.RATE), e.RATE)
            with patch.object(e, "decode", return_value=2), \
                    patch.object(e, "diarize", return_value=diar((0, 2, "B"))), \
                    patch.object(e, "Transcriber") as model:
                model.return_value.moss.return_value = moss("[0][S01]你好[2]")
                self.assertEqual(e.run(job), 0)
                result = (job / "result.json").read_bytes()
                self.assertEqual(e.run(job), 0)
                model.return_value.moss.assert_called_once_with(0, 2, ["MLX"])
            self.assertEqual((job / "result.json").read_bytes(), result)
            self.assertEqual(json.loads(result)["segments"][0]["speaker"], "S1")
            self.assertFalse((job / "audio.wav").exists())
            self.assertEqual(json.loads((job / "progress.json").read_text())["state"], "done")


class RecordingTests(unittest.TestCase):
    def test_raw_sound_becomes_an_ordinary_file(self):
        with TemporaryDirectory() as temp:
            job = Path(temp)
            wave = (np.sin(np.arange(48000 * 3) / 20) * 9000).astype("<i2")
            (job / "take.pcm").write_bytes(wave.tobytes())
            source = e.settle(job, 48000)
            self.assertEqual([p.name for p in job.iterdir()], ["source.m4a"])
            self.assertAlmostEqual(e.decode(source, lambda *_: None), 3, delta=.1)
            (job / "take.pcm").write_bytes(b"\0" * 100)
            with self.assertRaisesRegex(e.JobError, "Nothing"):
                e.settle(job, 48000)

    def test_live_text_is_cut_at_pauses(self):
        talk, hush = [-25.] * 10, [-70.] * 10
        cut = lambda *parts: record.divide(np.array(sum(parts, [])), -50)
        self.assertEqual(cut(hush, hush), (None, None))
        self.assertEqual(cut(hush, talk), (7, None))
        # A pause of 1 s is too early after 1 s of speech, but ends a longer sentence.
        self.assertEqual(cut(talk, hush), (0, None))
        self.assertEqual(cut(talk, hush, hush), (0, 13))
        self.assertEqual(cut(talk * 5, hush, talk), (0, 53))
        # Speech without any pause is cut at its quietest point.
        first, at = cut(talk * 16, [-40.] * 3, talk * 6)
        self.assertEqual((first, at), (0, 161))


if __name__ == "__main__":
    unittest.main()
