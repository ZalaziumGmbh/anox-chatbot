"""Copy a fenced Prisma database into a migrated empty target. Requires psycopg 3."""
import argparse
from datetime import datetime, timedelta, timezone
from graphlib import TopologicalSorter
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3

import psycopg

EPOCH = datetime(1970, 1, 1)
IGNORED = {"sqlite_sequence", "_prisma_migrations"}


def quoted(name):
    if not re.fullmatch(r"[a-zA-Z_][a-zA-Z_0-9]*", name):
        raise ValueError("Unexpected database identifier")
    return '"'+name+'"'


def canonical(value, kind):
    if value is None:
        return None
    if kind == "timestamp without time zone":
        if isinstance(value, (int, float)):
            return EPOCH+timedelta(milliseconds=value)
        if isinstance(value, str):
            value=datetime.fromisoformat(value)
        if value.tzinfo:
            value=value.astimezone(timezone.utc).replace(tzinfo=None)
        return value
    if kind == "boolean":
        if value not in (0,1,False,True):
            raise ValueError("Invalid stored boolean")
        return bool(value)
    return value


def rows(conn, table, columns):
    names=", ".join(quoted(name) for name,_ in columns)
    for row in conn.execute(f"SELECT {names} FROM {quoted(table)} ORDER BY id"):
        yield tuple(canonical(value,kind) for value,(_,kind) in zip(row,columns,strict=True))


def count_hash(records):
    digest=hashlib.sha256()
    count=0
    for row in records:
        digest.update((json.dumps(row,default=str,ensure_ascii=False,separators=(",",":"))+"\n").encode())
        count+=1
    return count,digest.digest()


def transfer(sqlite, pg, importing):
    pg.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
    if not importing:
        pg.execute("SET TRANSACTION READ ONLY")
    sqlite.execute("PRAGMA foreign_keys=ON")
    sqlite.execute("BEGIN")
    if sqlite.execute("PRAGMA integrity_check").fetchall()!=[("ok",)] or sqlite.execute("PRAGMA foreign_key_check").fetchone():
        raise ValueError("SQLite source integrity failure")
    names={r[0] for r in sqlite.execute("SELECT name FROM sqlite_schema WHERE type='table'")}-IGNORED
    pg_names={r[0] for r in pg.execute("SELECT tablename FROM pg_tables WHERE schemaname='public'")}-IGNORED
    if names!=pg_names or not names:
        raise ValueError("Application table inventories differ")
    graph={name:{r[2] for r in sqlite.execute(f"PRAGMA foreign_key_list({quoted(name)})")} for name in sorted(names)}
    counts={}
    src,dst=(sqlite,pg) if importing else (pg,sqlite)
    for name in TopologicalSorter(graph).static_order():
        table=quoted(name)
        if importing:
            pg.execute(f"LOCK TABLE {table} IN ACCESS EXCLUSIVE MODE")
        if dst.execute(f"SELECT 1 FROM {table} LIMIT 1").fetchone():
            raise ValueError("Choose an empty migrated destination")
        columns=pg.execute("SELECT column_name,data_type FROM information_schema.columns "
                           "WHERE table_schema='public' AND table_name=%s ORDER BY column_name",(name,)).fetchall()
        meta=list(sqlite.execute(f"PRAGMA table_info({table})"))
        if {c for c,_ in columns}!={c[1] for c in meta} or [c[1] for c in meta if c[5]]!=["id"]:
            raise ValueError("Unexpected Prisma columns in "+name)
        fields=", ".join(quoted(c) for c,_ in columns)
        params=", ".join(["%s" if importing else "?"]*len(columns))
        def payload():
            for record in rows(src,name,columns):
                if importing:
                    yield record
                else:
                    yield tuple((v-EPOCH)//timedelta(milliseconds=1) if isinstance(v,datetime) else v for v in record)
        with_cursor=dst.cursor()
        try:
            with_cursor.executemany(f"INSERT INTO {table} ({fields}) VALUES ({params})",payload())
        finally:
            with_cursor.close()
        expected=count_hash(rows(src,name,columns))
        if count_hash(rows(dst,name,columns))!=expected:
            raise ValueError("Row digest mismatch in "+name)
        counts[name]=expected[0]
        seq=pg.execute("SELECT pg_get_serial_sequence(%s,'id')",(name,)).fetchone()[0]
        if seq:
            sequence='.'.join(quoted(p) for p in seq.split('.'))
            if importing:
                high=sqlite.execute(f"SELECT coalesce(max(id),0) FROM {table}").fetchone()[0]
                old=sqlite.execute("SELECT seq FROM sqlite_sequence WHERE name=?",(name,)).fetchone()
                pg.execute(f"ALTER SEQUENCE {sequence} RESTART WITH {max(high,old[0] if old else 0)+1}")
            else:
                value,used=pg.execute(f"SELECT last_value,is_called FROM {sequence}").fetchone()
                sqlite.execute("DELETE FROM sqlite_sequence WHERE name=?",(name,))
                sqlite.execute("INSERT INTO sqlite_sequence(name,seq) VALUES (?,?)",(name,value if used else value-1))
    return counts


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("direction",choices=["import","export"])
    parser.add_argument("sqlite",type=Path)
    opt=parser.parse_args()
    importing=opt.direction=="import"
    path=opt.sqlite.resolve(strict=True)
    conn=sqlite3.connect(path.as_uri()+("?mode=ro" if importing else "?mode=rw"),uri=True)
    try:
        with conn, psycopg.connect(os.environ["DATABASE_URL"]) as pg:
            result=transfer(conn,pg,importing)
    finally:
        conn.close()
    print(json.dumps({"direction":opt.direction,"verified_rows":result},sort_keys=True))


if __name__=="__main__":
    main()
