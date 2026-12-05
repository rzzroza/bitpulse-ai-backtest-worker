import importlib.util
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

MODULE_PATH = Path(__file__).resolve().parents[1] / "scripts" / "generate-analysis.py"
spec = importlib.util.spec_from_file_location("generate_analysis", MODULE_PATH)
analysis = importlib.util.module_from_spec(spec)
spec.loader.exec_module(analysis)


def snapshot():
    return {
        "schemaVersion": 1,
        "status": "running",
        "updatedAt": "2026-12-04T03:00:00.000Z",
        "coverage": {
            "symbol": "BTCUSDT",
            "interval": "1d",
            "historyYears": 5.1,
            "candles": 1860,
            "complete": True,
        },
        "search": {"stage": "double", "trialsTested": 120, "seed": "private"},
        "leaderboard": [
            {
                "rank": 1,
                "name": "EMA 50",
                "family": "single",
                "returnPct": 12.5,
                "benchmarkPct": 20.0,
                "maxDrawdownPct": 8.2,
                "outOfSamplePct": -2.0,
                "trades": 22,
                "score": 4.1,
                "spec": {"secret": True},
            }
        ],
        "note": "public methodology",
        "candles": [{"private": "never send"}],
    }


class AnalysisTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        analysis.SUMMARY_PATH = root / "summary.json"
        analysis.REPORT_PATH = root / "ai-analysis.json"
        analysis.SUMMARY_PATH.write_text(json.dumps(snapshot()), encoding="utf-8")

    def tearDown(self):
        self.temp.cleanup()

    def test_input_contains_only_public_summary_fields(self):
        updated, payload = analysis.read_input()
        self.assertEqual(updated, snapshot()["updatedAt"])
        encoded = json.dumps(payload)
        self.assertNotIn("private", encoded)
        self.assertNotIn("spec", encoded)
        self.assertEqual(payload["data"]["candidates"][0]["netReturnPct"], 12.5)

    def test_refuses_incomplete_coverage_or_missing_candidates(self):
        value = snapshot()
        value["coverage"]["complete"] = False
        analysis.SUMMARY_PATH.write_text(json.dumps(value), encoding="utf-8")
        with self.assertRaises(ValueError):
            analysis.read_input()
        value["coverage"]["complete"] = True
        value["leaderboard"] = []
        analysis.SUMMARY_PATH.write_text(json.dumps(value), encoding="utf-8")
        self.assertFalse(analysis.needs_update())

    def test_only_requests_new_report_when_snapshot_timestamp_changes(self):
        self.assertTrue(analysis.needs_update())
        analysis.REPORT_PATH.write_text(
            json.dumps(
                {
                    "status": "ready",
                    "basedOnUpdatedAt": snapshot()["updatedAt"],
                    "model": "Qwen3-0.6B",
                }
            ),
            encoding="utf-8",
        )
        self.assertFalse(analysis.needs_update())
        value = snapshot()
        value["updatedAt"] = "2026-12-05T03:00:00.000Z"
        analysis.SUMMARY_PATH.write_text(json.dumps(value), encoding="utf-8")
        self.assertTrue(analysis.needs_update())

    def test_rejects_invalid_or_overlong_model_fields(self):
        self.assertIsNone(analysis.bounded("  ", 50))
        self.assertIsNone(analysis.bounded_list(["good", " "], 3, 300))
        self.assertIsNone(analysis.bounded_list(["a", "b", "c", "d"], 3, 300))
        self.assertEqual(analysis.bounded("x" * 600, 500), "x" * 500)

    def test_model_prompt_sends_bounded_data_and_accepts_only_structured_json(self):
        response_body = json.dumps(
            {
                "response": json.dumps(
                    {
                        "summary": "Benchmark unggul pada periode ini.",
                        "observations": ["Return strategi di bawah benchmark."],
                        "nextExperiments": ["Uji periode lain."],
                        "caution": "Bukan jaminan hasil mendatang.",
                    }
                )
            }
        ).encode()

        class Response(io.BytesIO):
            def __enter__(self):
                return self

            def __exit__(self, *_args):
                self.close()

        with patch.object(analysis.urllib.request, "urlopen", return_value=Response(response_body)) as urlopen:
            result = analysis.get_completion({"data": "public only"})
        request = urlopen.call_args.args[0]
        body = json.loads(request.data)
        self.assertEqual(body["model"], "qwen3:0.6b")
        self.assertEqual(body["format"]["type"], "object")
        self.assertEqual(result["observations"], ["Return strategi di bawah benchmark."])

    def test_retries_once_when_model_returns_truncated_json(self):
        valid = json.dumps(
            {
                "response": json.dumps(
                    {
                        "summary": "Benchmark unggul pada periode ini.",
                        "observations": ["Return strategi di bawah benchmark."],
                        "nextExperiments": ["Uji periode lain."],
                        "caution": "Bukan jaminan hasil mendatang.",
                    }
                )
            }
        ).encode()

        class Response(io.BytesIO):
            def __enter__(self):
                return self

            def __exit__(self, *_args):
                self.close()

        with patch.object(
            analysis.urllib.request,
            "urlopen",
            side_effect=[Response(json.dumps({"response": '{"summary":"cut'}).encode()), Response(valid)],
        ) as urlopen:
            result = analysis.get_completion({"data": "public only"})
        self.assertEqual(urlopen.call_count, 2)
        second_body = json.loads(urlopen.call_args_list[1].args[0].data)
        self.assertEqual(second_body["options"]["num_predict"], 720)
        self.assertFalse(second_body["format"]["additionalProperties"])
        self.assertEqual(result["summary"], "Benchmark unggul pada periode ini.")


if __name__ == "__main__":
    unittest.main()
