"""RunPod Serverless entry: the job's input is contract v1, the output its report."""
import runpod

from handler import run_job

runpod.serverless.start({"handler": lambda e: run_job(e["input"])})
