"""Isolated HTTPS worker. It emits one bounded response or nothing on failure."""

import sys
from http.client import HTTPException

from pydantic import Field

from pareto.boundaries import BoundaryModel
from pareto.evidence import WireResponse, socket_get


class Request(BoundaryModel):
    url: str = Field(max_length=8192)
    headers: dict[str, str]


def main() -> int:
    try:
        raw = sys.stdin.buffer.read(65537)
        if len(raw) > 65536:
            raise ValueError("Request too large")
        request = Request.model_validate_json(raw)
        response = socket_get(request.url, request.headers)
        wire = WireResponse(
            url=response.url,
            status=response.status,
            headers=response.headers,
            body=response.body.hex(),
        )
        sys.stdout.write(wire.model_dump_json())
        return 0
    except OSError, HTTPException, ValueError:
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
