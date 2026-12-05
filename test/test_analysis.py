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

    def test_v3_input_uses_only_candidates_from_complete_timeframes(self):
        value = {
            "schemaVersion": 3,
            "status": "scheduled",
            "updatedAt": "2026-12-06T03:00:00.000Z",
            "series": [
                {"interval": "15m", "complete": False, "historyYears": 1.2, "candles": 40000},
                {"interval": "1d", "complete": True, "historyYears": 5.1, "candles": 1860},
            ],
            "search": {"stage": "double", "trialsTested": 400},
            "leaderboard": [
                {"rank": 1, "name": "EMA intraday", "family": "single", "interval": "15m", "returnPct": 99, "benchmarkPct": 20, "maxDrawdownPct": 40, "outOfSamplePct": -10, "trades": 30, "score": 4},
                {"rank": 2, "name": "EMA daily", "family": "single", "interval": "1d", "returnPct": 12.5, "benchmarkPct": 20, "maxDrawdownPct": 8.2, "outOfSamplePct": -2, "trades": 22, "score": 3},
            ],
            "note": "summary",
        }
        analysis.SUMMARY_PATH.write_text(json.dumps(value), encoding="utf-8")
        updated, payload = analysis.read_input()
        self.assertEqual(updated, value["updatedAt"])
        self.assertEqual([row["strategy"] for row in payload["data"]["candidates"]], ["EMA daily"])
        self.assertEqual(payload["data"]["candidates"][0]["timeframe"], "1d")
        self.assertEqual(payload["data"]["series"][0]["interval"], "1d")
        self.assertNotIn("EMA intraday", json.dumps(payload))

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

    def test_factual_report_pairs_metrics_from_same_candidate(self):
        _, payload = analysis.read_input()
        report = analysis.build_report_content(payload, ["robustness"])
        self.assertIn("EMA 50", report["summary"])
        self.assertIn("12.50%", report["summary"])
        self.assertIn("20.00%", report["summary"])
        self.assertIn("8.20%", report["observations"][1])
        self.assertIn("-2.00%", report["observations"][1])
        self.assertIn("Uji EMA 50", report["nextExperiments"][0])
        self.assertIn("bukan optimum universal", report["caution"])

    def test_model_selects_only_allowlisted_experiment_codes(self):
        response_body = json.dumps(
            {"response": json.dumps({"experimentCodes": ["robustness", "benchmark"]})}
        ).encode()

        class Response(io.BytesIO):
            def __enter__(self):
                return self

            def __exit__(self, *_args):
                self.close()

        with patch.object(
            analysis.urllib.request, "urlopen", return_value=Response(response_body)
        ) as urlopen:
            result = analysis.get_completion({"data": "public only"})
        self.assertEqual(
            urlopen.call_args.kwargs["timeout"], analysis.MODEL_REQUEST_TIMEOUT_SECONDS
        )
        self.assertLessEqual(analysis.MODEL_REQUEST_TIMEOUT_SECONDS * 2, 600)
        request = urlopen.call_args.args[0]
        body = json.loads(request.data)
        self.assertEqual(body["model"], "qwen3:0.6b")
        self.assertFalse(body["format"]["additionalProperties"])
        self.assertEqual(result, ["robustness", "benchmark"])

    def test_retries_once_when_model_returns_truncated_json(self):
        valid = json.dumps(
            {"response": json.dumps({"experimentCodes": ["cost_sensitivity"]})}
        ).encode()

        class Response(io.BytesIO):
            def __enter__(self):
                return self

            def __exit__(self, *_args):
                self.close()

        with patch.object(
            analysis.urllib.request,
            "urlopen",
            side_effect=[
                Response(json.dumps({"response": '{"experimentCodes":["cost'}).encode()),
                Response(valid),
            ],
        ) as urlopen:
            result = analysis.get_completion({"data": "public only"})
        self.assertEqual(urlopen.call_count, 2)
        second_body = json.loads(urlopen.call_args_list[1].args[0].data)
        self.assertEqual(second_body["options"]["num_predict"], 720)
        self.assertEqual(result, ["cost_sensitivity"])

    def test_retries_when_ollama_envelope_is_not_an_object(self):
        valid = json.dumps(
            {"response": json.dumps({"experimentCodes": ["benchmark"]})}
        ).encode()

        class Response(io.BytesIO):
            def __enter__(self):
                return self

            def __exit__(self, *_args):
                self.close()

        with patch.object(
            analysis.urllib.request,
            "urlopen",
            side_effect=[Response(b"[]"), Response(valid)],
        ) as urlopen:
            result = analysis.get_completion({"data": "public only"})
        self.assertEqual(urlopen.call_count, 2)
        self.assertEqual(result, ["benchmark"])

    def test_invalid_final_ollama_envelope_fails_with_value_error(self):
        class Response(io.BytesIO):
            def __enter__(self):
                return self

            def __exit__(self, *_args):
                self.close()

        with patch.object(
            analysis.urllib.request,
            "urlopen",
            return_value=Response(b"null"),
        ):
            with self.assertRaisesRegex(ValueError, "setelah satu percobaan ulang"):
                analysis.get_completion({"data": "public only"})


if __name__ == "__main__":
    unittest.main()
