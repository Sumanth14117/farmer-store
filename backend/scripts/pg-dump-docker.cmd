@echo off
if not defined DOCKER_POSTGRES_CONTAINER set "DOCKER_POSTGRES_CONTAINER=skillfair-postgres-test"
docker exec -i %DOCKER_POSTGRES_CONTAINER% pg_dump %*
