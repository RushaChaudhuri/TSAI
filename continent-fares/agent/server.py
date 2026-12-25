"""Local API for the extension. Run: uvicorn server:app --port 8000"""

import json
from typing import Literal

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

import tools
from agent import MODEL, run_agent

app = FastAPI(title="Continent Fares agent")
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"chrome-extension://.*",
    allow_methods=["GET", "POST"],
    allow_headers=["*"],
)


class PlanRequest(BaseModel):
    origin: str = Field(min_length=3, max_length=3)
    origin_city: str = ""
    origin_country_code: str = "IN"
    destination: str = Field(min_length=3, max_length=3)
    city: str
    country: str
    country_code: str = Field(min_length=2, max_length=2)
    days: int = Field(ge=3, le=5)
    style: Literal["budget", "mid"] = "mid"
    currency: str = Field(default="INR", min_length=3, max_length=3)
    travelers: int = Field(default=1, ge=1, le=6)
    travelpayouts_token: str = ""


@app.get("/health")
def health():
    return {"ok": True, "model": MODEL}


@app.post("/plan")
def plan(req: PlanRequest):
    tools.RUNTIME["travelpayouts_token"] = req.travelpayouts_token

    def stream():
        for step in run_agent(req.model_dump(exclude={"travelpayouts_token"})):
            yield json.dumps(step, ensure_ascii=False) + "\n"

    return StreamingResponse(stream(), media_type="application/x-ndjson")
