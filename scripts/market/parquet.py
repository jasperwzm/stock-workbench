"""Parquet 读写引擎（DuckDB）。

生产环境用 DuckDB 把 NDJSON（可 gzip）写成按 `code, date` 排序的 Parquet，
并流式读回；离线测试用同一接口的假实现，不要求本机安装 duckdb。
"""
from __future__ import annotations

from pathlib import Path
from typing import Any, Dict, Iterator, Optional, Sequence, Tuple

try:
    from typing import Protocol as _Protocol
except ImportError:  # pragma: no cover
    _Protocol = object  # type: ignore

RAW_COLUMNS: Tuple[str, ...] = (
    "code",
    "date",
    "open",
    "high",
    "low",
    "close",
    "volume",
    "amount",
)
QFQ_COLUMNS: Tuple[str, ...] = ("code", "date", "close")

RAW_SELECT = (
    "CAST(code AS VARCHAR) AS code, "
    "CAST(date AS VARCHAR) AS date, "
    "CAST(open AS DOUBLE) AS open, "
    "CAST(high AS DOUBLE) AS high, "
    "CAST(low AS DOUBLE) AS low, "
    "CAST(close AS DOUBLE) AS close, "
    "CAST(volume AS DOUBLE) AS volume, "
    "CAST(amount AS DOUBLE) AS amount"
)
QFQ_SELECT = (
    "CAST(code AS VARCHAR) AS code, "
    "CAST(date AS VARCHAR) AS date, "
    "CAST(close AS DOUBLE) AS close"
)


class ParquetEngine(_Protocol):
    def write_raw(self, ndjson_path: Path, output_path: Path) -> None:
        ...

    def write_qfq(self, ndjson_path: Path, output_path: Path) -> None:
        ...

    def iter_raw(self, parquet_path: Path) -> Iterator[Tuple[Any, ...]]:
        ...

    def iter_qfq(self, parquet_path: Path) -> Iterator[Tuple[Any, ...]]:
        ...

    def stats_raw(self, parquet_path: Path) -> Dict[str, Any]:
        ...

    def stats_qfq(self, parquet_path: Path) -> Dict[str, Any]:
        ...


def _sql_string(value: Path) -> str:
    return "'" + str(value).replace("'", "''") + "'"


class DuckDbParquetEngine:
    """DuckDB 实现的 Parquet 引擎；只有真正读写时才导入 duckdb。"""

    def _connect(self) -> Any:
        try:
            import duckdb  # type: ignore
        except ImportError as exc:  # pragma: no cover - 仅在未安装 requirements 时出现
            raise RuntimeError("缺少 duckdb，请先安装 scripts/requirements.txt") from exc
        return duckdb.connect()

    def _copy(
        self,
        ndjson_path: Path,
        output_path: Path,
        select_sql: str,
    ) -> None:
        ndjson_path = Path(ndjson_path)
        output_path = Path(output_path)
        if not ndjson_path.is_file():
            raise RuntimeError(f"缺少待写入的 NDJSON 文件: {ndjson_path}")
        output_path.parent.mkdir(parents=True, exist_ok=True)
        con = self._connect()
        try:
            source = _sql_string(ndjson_path)
            target = _sql_string(output_path)
            sql = (
                f"COPY (SELECT {select_sql} FROM read_json_auto({source}) "
                f"ORDER BY code, date) TO {target} "
                "(FORMAT PARQUET, COMPRESSION ZSTD)"
            )
            con.execute(sql)
        finally:
            con.close()

    def write_raw(self, ndjson_path: Path, output_path: Path) -> None:
        self._copy(ndjson_path, output_path, RAW_SELECT)

    def write_qfq(self, ndjson_path: Path, output_path: Path) -> None:
        self._copy(ndjson_path, output_path, QFQ_SELECT)

    def _iter_rows(
        self,
        parquet_path: Path,
        columns: Sequence[str],
        order_by: str = "code, date",
    ) -> Iterator[Tuple[Any, ...]]:
        parquet_path = Path(parquet_path)
        con = self._connect()
        try:
            sql = (
                f"SELECT {', '.join(columns)} FROM read_parquet({_sql_string(parquet_path)}) "
                f"ORDER BY {order_by}"
            )
            cursor = con.execute(sql)
            while True:
                rows = cursor.fetchmany(5000)
                if not rows:
                    break
                for row in rows:
                    yield tuple(row)
        finally:
            con.close()

    def iter_raw(self, parquet_path: Path) -> Iterator[Tuple[Any, ...]]:
        return self._iter_rows(parquet_path, RAW_COLUMNS)

    def iter_qfq(self, parquet_path: Path) -> Iterator[Tuple[Any, ...]]:
        return self._iter_rows(parquet_path, QFQ_COLUMNS)

    def _stats(self, parquet_path: Path) -> Dict[str, Any]:
        parquet_path = Path(parquet_path)
        con = self._connect()
        try:
            row = con.execute(
                f"SELECT count(*), count(DISTINCT code), count(DISTINCT date), "
                f"min(date), max(date) FROM read_parquet({_sql_string(parquet_path)})"
            ).fetchone()
        finally:
            con.close()
        row = row or (0, 0, 0, None, None)
        return {
            "rowCount": int(row[0] or 0),
            "symbolCount": int(row[1] or 0),
            "dateCount": int(row[2] or 0),
            "start": row[3],
            "end": row[4],
        }

    def stats_raw(self, parquet_path: Path) -> Dict[str, Any]:
        return self._stats(parquet_path)

    def stats_qfq(self, parquet_path: Path) -> Dict[str, Any]:
        return self._stats(parquet_path)


def default_engine() -> ParquetEngine:
    return DuckDbParquetEngine()
