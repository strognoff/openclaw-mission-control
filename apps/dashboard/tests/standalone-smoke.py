"""Run from the repo root AFTER isolated V2 dashboard build. Test-only credentials and loopback mock API. Never run against production."""
import http.server, threading, subprocess, os, time, secrets, hmac, hashlib, base64, http.client, json
from html.parser import HTMLParser
owner=secrets.token_hex(32); admin=secrets.token_hex(32); hits=[]
class App(http.server.BaseHTTPRequestHandler):
 def log_message(self,*a): pass
 def do_GET(self):
  hits.append(self.path)
  if self.headers.get('Authorization')!='Bearer '+admin:self.send_error(401);return
  if 'stream' in self.path:
   data=b'event: snapshot_updated\ndata: {}\n\n'; self.send_response(200);self.send_header('Content-Type','text/event-stream')
  else:
   data=json.dumps({'agents':[],'snapshots':[],'events':[]}).encode();self.send_response(200);self.send_header('Content-Type','application/json')
  self.send_header('Content-Length',str(len(data)));self.end_headers();self.wfile.write(data)
srv=http.server.ThreadingHTTPServer(('127.0.0.1',0),App);threading.Thread(target=srv.serve_forever,daemon=True).start()
env=dict(os.environ,HOSTNAME='127.0.0.1',PORT='18791',MC_OWNER_TOKEN=owner,MC_ADMIN_KEY=admin,MC_API_BASE_URL=f'http://127.0.0.1:{srv.server_port}',NEXT_TELEMETRY_DISABLED='1')
env['MC_API_BASE']=env['MC_API_BASE_URL'];env['MC_API_URL']=env['MC_API_BASE_URL']
log=open('/tmp/mc-v2-smoke-20261229.log','w')
p=subprocess.Popen(['node','apps/dashboard/.next/standalone/apps/dashboard/server.js'],env=env,stdout=log,stderr=log)
def call(path,cookie=None,method='GET',body=None,headers=None):
 c=http.client.HTTPConnection('127.0.0.1',18791,timeout=4)
 headers=dict(headers or {})
 if cookie:headers['Cookie']='mc_owner_session='+cookie
 c.request(method,path,body=body,headers=headers);r=c.getresponse(); result=(r.status,r.getheader('Location'),r.read(160000),r.getheader('Set-Cookie'));c.close();return result
try:
 for _ in range(30):
  try: call('/agents/login');break
  except OSError:time.sleep(.3)
 base='/agents'
 for path,cookie,allowed in [('',None,(302,303,307,308)),('/login',None,(200,)),('/api/v1/agents/snapshots',None,(401,)),('/api/v1/agents/events/stream',None,(401,)),('/api/v1/agents/snapshots','forged',(401,)),('/api/v1/agents/events/stream','forged',(401,)),('','forged',(302,303,307,308))]:
  st,loc,b,_=call(base+path,cookie);print(path or '/',('forged' if cookie else 'none'),st,loc);assert st in allowed,(path,st,loc); assert owner.encode() not in b and admin.encode() not in b
  if st in (302,303,307,308):assert loc and loc.endswith('/agents/login') and '/agents/agents/' not in loc,loc
 assert not hits,hits
 class Form(HTMLParser):
  def __init__(self):super().__init__();self.hidden=[]
  def handle_starttag(self,tag,attrs):
   d=dict(attrs)
   if tag=='input' and d.get('type')=='hidden' and '$ACTION' in d.get('name',''):self.hidden.append((d['name'],d.get('value','')))
 st,_,b,_=call('/agents/login');f=Form();f.feed(b.decode());assert f.hidden
 boundary='----MCTest'+secrets.token_hex(8)
 def login(token):
  fields=f.hidden+[('token',token)]
  body=''.join('--'+boundary+'\r\nContent-Disposition: form-data; name="'+k+'"\r\n\r\n'+v+'\r\n' for k,v in fields)+'--'+boundary+'--\r\n'
  return call('/agents/login',method='POST',body=body.encode(),headers={'Content-Type':'multipart/form-data; boundary='+boundary,'Origin':'http://127.0.0.1:18791'})
 st,loc,b,setcookie=login('wrong');print('invalid login',st,loc,bool(setcookie));assert st in (302,303,307,308) and not setcookie and loc == '/agents/login?error=invalid'
 st,loc,b,setcookie=login(owner);print('valid login',st,loc,bool(setcookie));assert st in (302,303,307,308) and setcookie and 'HttpOnly' in setcookie and 'Secure' in setcookie and 'Path=/agents' in setcookie, (st,loc,bool(setcookie))
 assert owner not in setcookie and admin not in setcookie and loc in ('/agents','/agents/'),loc
 cookie=setcookie.split(';',1)[0].split('=',1)[1]
 for path,method,allowed in [('', 'GET',(200,)),('/api/v1/agents/snapshots','GET',(200,)),('/api/v1/agents/events/stream','GET',(200,)),('/api/v1/agents/admin/keys','GET',(400,403,404)),('/api/v1/agents/admin/keys','POST',(405,403,404))]:
  st,loc,b,_=call(base+path,cookie,method);print('auth',path or '/',method,st,loc);assert st in allowed,(path,st,loc);assert owner.encode() not in b and admin.encode() not in b
 assert not any('/admin/' in h for h in hits)
 print('Mock API authorized GET paths',hits)
finally:
 p.terminate()
 try:p.wait(timeout=5)
 except subprocess.TimeoutExpired:p.kill();p.wait()
 srv.shutdown();log.close()
