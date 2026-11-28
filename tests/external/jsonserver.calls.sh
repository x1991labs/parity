curl http://BASE/posts
curl "http://BASE/posts?_page=1&_limit=2"
curl "http://BASE/posts?_page=2&_limit=2"
curl "http://BASE/posts?_sort=title&_order=desc"
curl http://BASE/posts/1
curl http://BASE/posts/1/comments
curl "http://BASE/posts/1?_embed=comments"
curl "http://BASE/comments?_expand=post"
curl "http://BASE/posts?authorId=1"
curl http://BASE/posts/999
curl http://BASE/profile
curl -X POST http://BASE/posts -H "Content-Type: application/json" -d '{"title":"New","authorId":2}'
curl -X PATCH http://BASE/posts/2 -H "Content-Type: application/json" -d '{"title":"Renamed"}'
curl http://BASE/posts/2
