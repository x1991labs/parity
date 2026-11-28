curl http://BASE/get?page=2
curl http://BASE/headers
curl http://BASE/uuid
curl http://BASE/ip
curl http://BASE/user-agent
curl -u alice:wonderland http://BASE/basic-auth/alice/wonderland
curl -H "Authorization: Bearer abc123token" http://BASE/bearer
curl http://BASE/status/418
curl http://BASE/json
curl http://BASE/links/3/1
curl http://BASE/response-headers?x=1
curl -X POST http://BASE/post -H "Content-Type: application/json" -d '{"name":"parity","n":3}'
curl -X PUT http://BASE/anything/items/7 -H "Content-Type: application/json" -d '{"qty":2}'
curl http://BASE/range/32
curl http://BASE/unstable?failure_rate=0.5
curl http://BASE/stream/3
curl http://BASE/cookies/set?session=xyz
curl http://BASE/redirect-to?url=/get
