# ADR-001: Single Next.js Runtime, Supabase Postgres, and Customer-Cloud Portability

**Date:** 2026-12-07 · **Status:** Accepted

## Decision
Build a single Next.js (App Router, TypeScript strict mode) application using Drizzle ORM over standard PostgreSQL, deployed on **Vercel Pro** backed by **Supabase PostgreSQL** for the live prototype demo, accompanied by a multi-stage standalone **Docker** image (`output: "standalone"`). Avoid introducing a separate Python microservice for this take-home.

## Rationale & Trade-Offs
A single TypeScript codebase keeps inventory arithmetic, Zod contracts, server routes, and UI strictly type-aligned with zero cross-service serialization drift, matching a 1-day sprint while demonstrating production discipline. Using standard PostgreSQL migrations and `postgres.js` (with `prepare: false` for Supabase Transaction Pooler compatibility) avoids vendor lock-in to Supabase-proprietary APIs: the exact same container image and migrations map cleanly to **Azure Container Apps + Azure Database for PostgreSQL + Azure Key Vault** inside a customer's cloud. *(The demo runs on Vercel + Supabase; Azure deployment is documented as the target production mapping, never claimed as currently deployed.)*
