const test=require("node:test");const assert=require("node:assert/strict");const fs=require("node:fs");const os=require("node:os");const path=require("node:path");const crypto=require("node:crypto");const imageStorage=require("../productImageStorage");const sharp=require("sharp");

const root=fs.mkdtempSync(path.join(os.tmpdir(),"farmer-store-m4-products-"));process.env.NODE_ENV="test";process.env.JWT_SECRET="m4-isolated-test-secret-never-use-in-production-123";process.env.DB_FILE=path.join(root,"test.sqlite");process.env.UPLOAD_DIR=path.join(root,"uploads");process.env.ENV_FILE=path.join(root,"absent.env");

const db=require("../db");const{createApp}=require("../index");const{run,get,all}=require("../sqlite");let server,base;

async function request(url,{token,method="GET",body,form}={}){const headers={};if(token)headers.Authorization=`Bearer ${token}`;if(body!==undefined)headers["Content-Type"]="application/json";const response=await fetch(`${base}${url}`,{method,headers,body:form|| (body===undefined?undefined:JSON.stringify(body))});const data=response.status===204?null:await response.json();return{response,data};}

async function signup(name,email){const r=await request("/auth/signup",{method:"POST",body:{name,email,password:"m4-test-password-123"}});assert.equal(r.response.status,201);return r.data;}

test("M4 farmer products, moderation, market visibility, inventory and image safety",async t=>{await db.ready;const app=createApp({database:db,secret:process.env.JWT_SECRET,allowedOrigins:["http://localhost:5173"]});server=app.listen(0,"127.0.0.1");await new Promise(resolve=>server.once("listening",resolve));base=`http://127.0.0.1:${server.address().port}/api`;t.after(async()=>{await new Promise(resolve=>server.close(resolve));await db.closeAsync().catch(()=>{});fs.rmSync(root,{recursive:true,force:true});});

  const customer=await signup("M4 Customer","customer-m4@example.test"),farmer=await signup("M4 Farmer","farmer-m4@example.test"),other=await signup("M4 Other","other-m4@example.test"),unapproved=await signup("M4 Pending","pending-m4@example.test"),admin=await signup("M4 Admin","admin-m4@example.test");

  // Moderation decisions are content-version guarded: read the current version from the
  // admin detail endpoint so the decision targets the content just reviewed.
  const moderate=async(id,action,extra={})=>{const detail=await request(`/admin/products/${id}`,{token:admin.accessToken});assert.equal(detail.response.status,200);return request(`/admin/products/${id}/${action}`,{token:admin.accessToken,method:"POST",body:{...extra,content_version:detail.data.product.content_version}});};

  await run(db,"UPDATE users SET role='farmer' WHERE id IN (?, ?, ?)",[farmer.user.id,other.user.id,unapproved.user.id]);await run(db,"UPDATE users SET role='admin',is_admin=1 WHERE id=?",[admin.user.id]);

  for(const u of [farmer.user,other.user])await run(db,"INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved',?,?)",[u.id,`${u.name} Farm`,u.name]);await run(db,"INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'pending','Not approved','Pending Farmer')",[unapproved.user.id]);

  const category=await request("/admin/products/categories",{token:admin.accessToken,method:"POST",body:{name:"Leafy Greens"}});assert.equal(category.response.status,201);assert.equal((await request("/admin/products/categories",{token:admin.accessToken})).response.status,200);assert.equal((await request("/admin/products/categories",{token:admin.accessToken,method:"POST",body:{name:" leafy   greens "}})).response.status,409);

  const productBody={name:"Farm Spinach",description:"Fresh harvested spinach",category_id:category.data.category.id,price:42.5,unit:"bunch",quantity:2,harvest_date:"2026-11-27",location:"Local farm",available:true};

  assert.equal((await request("/products/farmer",{token:customer.accessToken,method:"POST",body:productBody})).response.status,403);

  assert.equal((await request("/products/farmer",{token:unapproved.accessToken,method:"POST",body:productBody})).response.status,403);

  const created=await request("/products/farmer",{token:farmer.accessToken,method:"POST",body:productBody});assert.equal(created.response.status,201);const id=created.data.product.id;assert.equal(created.data.product.approval_status,"pending");assert.equal((await request("/products/farmer",{token:farmer.accessToken,method:"POST",body:{...productBody,price:0}})).response.status,400);

  assert.equal((await request(`/products/mine/${id}`,{token:other.accessToken})).response.status,404);assert.equal((await request(`/products/mine/${id}`,{token:other.accessToken,method:"PATCH",body:{price:1}})).response.status,404);assert.equal((await request(`/products/mine/${id}`,{token:other.accessToken,method:"DELETE"})).response.status,404);assert.equal((await request(`/products/mine/${id}/images`,{token:other.accessToken,method:"POST",form:new FormData()})).response.status,404);

  const pendingMarket=await request("/products?limit=10");assert.equal(pendingMarket.data.products.some(p=>p.id===id),false);assert.equal((await request(`/products/${id}`)).response.status,404);

  assert.equal((await request(`/admin/products/${id}/approve`,{token:farmer.accessToken,method:"POST",body:{}})).response.status,403);

  const rejected=await moderate(id,"reject",{reason:"Please add clearer harvest and storage details."});assert.equal(rejected.response.status,200);assert.equal((await request(`/admin/products/${id}/history`,{token:admin.accessToken})).data.history.length,1);

  const editRejected=await request(`/products/mine/${id}`,{token:farmer.accessToken,method:"PATCH",body:{name:"Farm Spinach bunches"}});assert.equal(editRejected.response.status,200);assert.equal(editRejected.data.product.approval_status,"rejected");assert.match(editRejected.data.product.moderation_reason,/harvest/);const resubmit=await request(`/products/mine/${id}/resubmit`,{token:farmer.accessToken,method:"POST",body:{}});assert.equal(resubmit.response.status,200);assert.equal(resubmit.data.product.approval_status,"pending");assert.equal(resubmit.data.product.moderation_reason,null);

  const validPng=await sharp({create:{width:3,height:3,channels:4,background:{r:10,g:120,b:40,alpha:0.5}}}).png().toBuffer();const uploadForm=new FormData();uploadForm.append("image",new Blob([validPng],{type:"image/svg+xml"}),"../../not-an-image.svg");const upload=await request(`/products/mine/${id}/images`,{token:farmer.accessToken,method:"POST",form:uploadForm});assert.equal(upload.response.status,201);assert.match(upload.data.image.url,/^\/api\/product-images\/[0-9a-f-]{36}\.png$/);const served=await fetch(`${base.replace(/\/api$/ ,"")}${upload.data.image.url}`);assert.equal(served.status,200);assert.equal(served.headers.get("content-type"),"image/png");assert.equal(served.headers.get("x-content-type-options"),"nosniff");

  assert.equal((await request(`/products/mine/${id}/images/${upload.data.image.id}`,{token:other.accessToken,method:"DELETE"})).response.status,404);const orphanKey=`${crypto.randomUUID()}.jpg`,orphanPath=path.join(imageStorage.storageDirectory(),orphanKey),unmanagedPath=path.join(imageStorage.storageDirectory(),"manual.txt");await fs.promises.writeFile(orphanPath,Buffer.from("orphan"));await fs.promises.writeFile(unmanagedPath,Buffer.from("preserve"));assert.equal(await imageStorage.cleanupOrphanedImages(db),1);assert.equal(fs.existsSync(orphanPath),false);assert.equal(fs.existsSync(unmanagedPath),true);
  const badForm=new FormData();badForm.append("image",new Blob(["<svg><script>alert(1)</script></svg>\u0000"],{type:"image/png"}),"photo.png");assert.equal((await request(`/products/mine/${id}/images`,{token:farmer.accessToken,method:"POST",form:badForm})).response.status,400);

  assert.equal((await moderate(id,"approve")).response.status,200);const visible=await request("/products?limit=10&sort=price_asc");assert.equal(visible.data.products.find(p=>p.id===id).price,42.5);const publicDetail=await request(`/products/${id}`);assert.equal(publicDetail.data.product.moderation_reason,undefined);assert.equal(publicDetail.data.product.email,undefined);assert.equal((await request(`/admin/products/${id}`,{token:admin.accessToken})).data.product.images.length,1);assert.equal((await request(`/products?q=spinach&category=${category.data.category.id}&minPrice=40&maxPrice=45&limit=1`)).data.total,1);assert.equal((await request("/products?minPrice=50&limit=10")).data.products.some(p=>p.id===id),false);

  const address={name:"Test Buyer",phone:"+91 98765 43210",street:"12 Market Road",city:"Mysuru",pincode:"570001"};const order=await request("/orders",{token:customer.accessToken,method:"POST",body:{address,items:[{productId:id,quantity:1}]}});assert.equal(order.response.status,201);assert.equal(order.data.order.items[0].price,42.5);assert.equal((await get(db,"SELECT quantity FROM products WHERE id=?",[id])).quantity,1);assert.equal((await request("/orders",{token:customer.accessToken,method:"POST",body:{address,items:[{productId:id,quantity:2}]}})).response.status,409);assert.equal((await request(`/products/mine/${id}/images/${upload.data.image.id}`,{token:farmer.accessToken,method:"DELETE"})).response.status,204);assert.equal(fs.existsSync(path.join(imageStorage.storageDirectory(),upload.data.image.url.split("/").pop())),false);

  const zeroStock=await request("/products/farmer",{token:farmer.accessToken,method:"POST",body:{...productBody,name:"Zero Stock Probe",quantity:0,available:true}});assert.equal(zeroStock.response.status,201);assert.equal(zeroStock.data.product.available,false);assert.equal((await moderate(zeroStock.data.product.id,"approve")).response.status,200);assert.equal((await request(`/products/mine/${zeroStock.data.product.id}`,{token:farmer.accessToken,method:"PATCH",body:{available:true}})).response.status,400);assert.equal((await request(`/admin/products/${zeroStock.data.product.id}/availability`,{token:admin.accessToken,method:"PATCH",body:{available:true}})).response.status,409);assert.equal((await request("/products?limit=100")).data.products.some(p=>p.id===zeroStock.data.product.id),false);

  await run(db,"UPDATE users SET status='suspended' WHERE id=?",[farmer.user.id]);assert.equal((await request(`/products/mine/${id}`,{token:farmer.accessToken})).response.status,401);assert.equal((await request(`/products/${id}`)).response.status,404);const recordedAuditEvents=(await get(db,"SELECT (SELECT COUNT(*) FROM product_moderation_history WHERE product_id=?) + (SELECT COUNT(*) FROM product_submission_events WHERE product_id=?) + (SELECT COUNT(*) FROM product_content_submissions WHERE product_id=?) + (SELECT COUNT(*) FROM legacy_inventory_events WHERE product_id=?) AS n",[id,id,id,id])).n;assert.equal((await request(`/admin/products/${id}/history`,{token:admin.accessToken})).data.history.length,recordedAuditEvents,"history must expose every recorded moderation, resubmission, content and inventory event");

  assert.equal((await get(db,"PRAGMA integrity_check")).integrity_check,"ok");assert.equal((await all(db,"PRAGMA foreign_key_check")).length,0);

});

test("M4 image detector accepts supported image structures and rejects misleading content",()=>{const{detectImage}=require("../productImageStorage");const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1s8AAAAASUVORK5CYII=","base64");const jpeg=Buffer.from([0xff,0xd8,0xff,0xc0,0,11,8,0,1,0,1,1,1,0x11,0,0xff,0xda,0,8,1,1,0,0,0x3f,0,0,0xff,0xd9]);const webp=Buffer.concat([Buffer.from("RIFF"),Buffer.from([22,0,0,0]),Buffer.from("WEBPVP8X"),Buffer.from([10,0,0,0]),Buffer.alloc(10)]);assert.equal(detectImage(jpeg),"image/jpeg");assert.equal(detectImage(png),"image/png");assert.equal(detectImage(webp),"image/webp");assert.equal(detectImage(Buffer.from("<svg><script>alert(1)</script></svg>")),null);assert.equal(detectImage(Buffer.from([0xff,0xd8,0xff,0xd9])),null);});
