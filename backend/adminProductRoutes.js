const express = require("express");
const { get, all, run, transaction } = require("./sqlite");
const { requireAdmin } = require("./middleware");
const { makeProduct, productRow, productContentVersion } = require("./productRoutes");
const { effectiveAttributeSchema } = require("./adminCategoryRoutes");
const { PUBLIC_PRODUCT_PREDICATE } = require("./productVisibility");
const { appendAdminAuditEvent } = require("./adminAudit");

function createAdminProductRouter({db,auth}) {
  const router=express.Router();router.use(auth,requireAdmin);
  router.get("/",async(req,res)=>{const status=req.query.status||"";if(status&&!['pending','approved','rejected'].includes(status))return res.status(400).json({error:"Invalid moderation status"});const q=typeof req.query.q==="string"?req.query.q.trim().slice(0,100).toLowerCase():"";const limitRaw=req.query.limit===undefined?25:Number(req.query.limit),offset=req.query.offset===undefined?0:Number(req.query.offset);if(!Number.isInteger(limitRaw)||limitRaw<1||!Number.isInteger(offset)||offset<0||offset>100000)return res.status(400).json({error:"Invalid pagination"});const limit=Math.min(100,limitRaw);const where=["p.archived_at IS NULL"],params=[];if(status){where.push("p.approval_status=?");params.push(status);}if(q){where.push("(instr(lower(p.name),?)>0 OR instr(lower(COALESCE(u.name,'')),?)>0 OR instr(lower(COALESCE(a.farm_name,'')),?)>0)");params.push(q,q,q);}const clause=where.length?`WHERE ${where.join(" AND ")}`:"";const joins="FROM products p LEFT JOIN users u ON u.id=p.owner_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id LEFT JOIN product_categories c ON c.id=p.category_id LEFT JOIN product_images im ON im.id=p.primary_image_id AND im.product_id=p.id LEFT JOIN provider_images pi ON pi.id=p.primary_external_image_id AND pi.product_id=p.id";try{const total=(await get(db,`SELECT COUNT(*) AS total ${joins} ${clause}`,params)).total;const rows=await all(db,`SELECT p.*,c.name AS category_name,im.storage_key AS primary_storage_key,im.source_type AS primary_image_source_type,im.rights_status AS primary_image_rights_status,im.rights_attribution_text AS primary_image_attribution_text,im.rights_attribution_url AS primary_image_attribution_url,im.rights_license_name AS primary_image_license_name,im.rights_license_url AS primary_image_license_url,pi.image_url AS primary_external_image_url,pi.provider AS primary_external_provider,pi.source_url AS primary_external_source_url,pi.creator AS primary_external_creator,pi.attribution_text AS primary_external_attribution_text,pi.attribution_url AS primary_external_attribution_url,pi.license_name AS primary_external_license_name,pi.license_url AS primary_external_license_url,u.name AS farmer_account_name,u.email AS farmer_email,a.farm_name AS farm_name ${joins} ${clause} ORDER BY CASE p.approval_status WHEN 'pending' THEN 0 ELSE 1 END,p.updated_at DESC LIMIT ? OFFSET ?`,[...params,limit,offset]);const summary=await all(db,"SELECT approval_status,COUNT(*) AS count FROM products WHERE archived_at IS NULL GROUP BY approval_status");return res.json({products:rows.map(r=>({...makeProduct(r),approval_status:r.approval_status,moderation_reason:r.moderation_reason,farmer:{id:r.owner_user_id,name:r.farm_name||r.farmer_account_name||null,email:r.owner_user_id?r.farmer_email:null}})),total,limit,offset,summary:Object.fromEntries(summary.map(r=>[r.approval_status,r.count]))});}catch{return res.status(500).json({error:"Unable to list products"});}});
  router.get("/:id/history",async(req,res)=>{
    const id=Number(req.params.id);
    if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Invalid product ID"});
    try {
      if(!await get(db,"SELECT id FROM products WHERE id=?",[id]))return res.status(404).json({error:"Product not found"});
      const moderation=await all(db,"SELECT h.id,h.product_id,h.previous_status,h.new_status,h.reason,h.created_at,u.name AS admin_name,'moderation' AS event_type,NULL AS content_snapshot_json FROM product_moderation_history h JOIN users u ON u.id=h.admin_id WHERE h.product_id=?",[id]);
      const submissions=await all(db,"SELECT s.id,s.product_id,s.previous_status,s.new_status,'Resubmitted by the farmer for review' AS reason,s.created_at,NULL AS admin_name,'resubmitted' AS event_type,NULL AS content_snapshot_json FROM product_submission_events s WHERE s.product_id=?",[id]);
      const content=await all(db,"SELECT c.id,c.product_id,c.previous_status,c.new_status,('Farmer submitted content change: '||c.change_type) AS reason,c.created_at,NULL AS admin_name,c.change_type AS event_type,c.content_snapshot_json FROM product_content_submissions c WHERE c.product_id=?",[id]);
      const inventory=await all(db,"SELECT e.id,e.product_id,CAST(e.previous_quantity AS TEXT) AS previous_status,CAST(e.new_quantity AS TEXT) AS new_status,'Admin recorded explicit legacy inventory' AS reason,e.created_at,u.name AS admin_name,'legacy_inventory' AS event_type,NULL AS content_snapshot_json FROM legacy_inventory_events e JOIN users u ON u.id=e.admin_user_id WHERE e.product_id=?",[id]);
      const history=[...moderation,...submissions,...content,...inventory].map(event=>({...event,content_snapshot:event.content_snapshot_json?JSON.parse(event.content_snapshot_json):null})).sort((a,b)=>String(b.created_at).localeCompare(String(a.created_at))||b.id-a.id);
      return res.json({history});
    } catch { return res.status(500).json({error:"Unable to load moderation history"}); }
  });
  async function decide(req,res,nextStatus){
    const id=Number(req.params.id), reason=typeof req.body?.reason==="string"?req.body.reason.trim():"", expectedVersion=req.body?.content_version;
    if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Invalid product ID"});
    if(nextStatus==="rejected"&&(reason.length<10||reason.length>1000))return res.status(400).json({error:"Provide a rejection reason of 10 to 1000 characters"});
    if(typeof expectedVersion!=="string"||!/^[0-9a-f]{64}$/.test(expectedVersion))return res.status(400).json({error:"Reload the product before recording a moderation decision"});
    if(req.body&&Object.keys(req.body).some(k=>!['reason','content_version'].includes(k)))return res.status(400).json({error:"Unsupported moderation field"});
    try{
      const result=await transaction(db,async()=>{
        const p=await get(db,"SELECT * FROM products WHERE id=?",[id]);
        if(!p)return null;
        if(p.archived_at)return {archived:true};
        if(p.owner_user_id===req.user.id)return {self:true};
        if(p.owner_user_id){const owner=await get(db,"SELECT role,status FROM users WHERE id=?",[p.owner_user_id]);if(!owner||owner.role!=="farmer"||owner.status!=="active")return {ownerUnavailable:true};}
        const uploads=await all(db,"SELECT id,'upload' AS source,storage_key,mime_type,file_size,sort_order,rights_status FROM product_images WHERE product_id=? ORDER BY sort_order,id",[id]);
        const providers=await all(db,"SELECT id,'provider' AS source,sort_order,provider,provider_asset_id,image_url,source_url,creator,attribution_text,attribution_url,license_name,license_url FROM provider_images WHERE product_id=? ORDER BY sort_order,id",[id]);
        const images=[...uploads,...providers];
        if(productContentVersion(p,images)!==expectedVersion)return {stale:true};
        const now=new Date().toISOString();
        await run(db,"UPDATE products SET approval_status=?,moderation_reason=?,reviewed_by=?,reviewed_at=?,updated_at=? WHERE id=?",[nextStatus,nextStatus==="rejected"?reason:null,req.user.id,now,now,id]);
        await run(db,"INSERT INTO product_moderation_history(product_id,admin_id,previous_status,new_status,reason) VALUES(?,?,?,?,?)",[id,req.user.id,p.approval_status,nextStatus,nextStatus==="rejected"?reason:null]);
        return productRow(db,id);
      });
      if(!result)return res.status(404).json({error:"Product not found"});
      if(result.archived)return res.status(409).json({error:"Archived products cannot be moderated"});
      if(result.self)return res.status(403).json({error:"Administrators cannot moderate their own product"});
      if(result.ownerUnavailable)return res.status(409).json({error:"Products from inactive farmer accounts cannot be moderated"});
      if(result.stale)return res.status(409).json({error:"Product content changed after it was loaded. Reload before deciding."});
      return res.json({product:{...makeProduct(result),approval_status:result.approval_status,moderation_reason:result.moderation_reason}});
    }catch{return res.status(500).json({error:"Unable to update product moderation"});}
  }
  router.post("/:id/approve",(req,res)=>decide(req,res,"approved"));router.post("/:id/reject",(req,res)=>decide(req,res,"rejected"));
  // Archived listings must never become purchasable again, so availability changes are
  // refused for them and the update itself is guarded on archived_at (audit finding F-02).
  router.patch("/:id/availability", async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1 || typeof req.body?.available !== "boolean" || Object.keys(req.body).length !== 1) {
      return res.status(400).json({ error: "Provide a valid availability value" });
    }
    try {
      const result = await transaction(db, async () => {
        const product = await get(db, "SELECT id,quantity,available,archived_at FROM products WHERE id=?", [id]);
        if (!product) return null;
        if (product.archived_at) return { archived: true };
        if (req.body.available && Number(product.quantity) <= 0) return { blocked: true };
        const next = req.body.available ? 1 : 0;
        const updated = await run(db, "UPDATE products SET available=?,auto_sold_out=0,updated_at=CURRENT_TIMESTAMP WHERE id=? AND archived_at IS NULL", [next, id]);
        if (updated.changes !== 1) return { archived: true };
        await appendAdminAuditEvent(db, { actorUserId: req.user.id, action: "product.availability_changed", entityType: "product", entityId: id, metadata: { from_available: Boolean(product.available), to_available: Boolean(next) } });
        return { ok: true };
      });
      if (!result) return res.status(404).json({ error: "Product not found" });
      if (result.archived) return res.status(409).json({ error: "Archived products cannot be made available" });
      if (result.blocked) return res.status(409).json({ error: "Set a positive quantity before marking the product available" });
      return res.json({ ok: true });
    } catch { return res.status(500).json({ error: "Unable to update availability" }); }
  });
  router.patch("/:id/legacy-inventory",async(req,res)=>{const id=Number(req.params.id),quantity=req.body?.quantity;if(!Number.isSafeInteger(id)||id<1||!Number.isSafeInteger(quantity)||quantity<0||quantity>100000000||Object.keys(req.body||{}).some(k=>k!=="quantity"))return res.status(400).json({error:"Provide an explicit whole-number inventory quantity"});try{const result=await transaction(db,async()=>{const product=await get(db,"SELECT id,owner_user_id,quantity,reserved_quantity,archived_at FROM products WHERE id=?",[id]);if(!product)return null;if(product.archived_at)return {archived:true};if(product.owner_user_id!==null)return {notLegacy:true};const reserved=Number(product.reserved_quantity)||0;if(quantity<reserved)return {blocked:true};const availableQuantity=quantity-reserved;const previousOnHand=(Number(product.quantity)||0)+reserved;await run(db,"UPDATE products SET quantity=?,available=?,auto_sold_out=0,updated_at=CURRENT_TIMESTAMP WHERE id=? AND owner_user_id IS NULL AND archived_at IS NULL",[availableQuantity,quantity>0?1:0,id]);await run(db,"INSERT INTO legacy_inventory_events(product_id,admin_user_id,previous_quantity,new_quantity) VALUES(?,?,?,?)",[id,req.user.id,previousOnHand,quantity]);return {quantity:availableQuantity,reserved_quantity:reserved,on_hand_quantity:quantity,available:quantity>0};});if(!result)return res.status(404).json({error:"Product not found"});if(result.archived)return res.status(409).json({error:"Archived products cannot receive inventory"});if(result.notLegacy)return res.status(409).json({error:"Explicit inventory adjustment is only for legacy ownerless products"});if(result.blocked)return res.status(409).json({error:"Quantity cannot be less than the stock already reserved by unpaid orders"});return res.json({inventory:result});}catch{return res.status(500).json({error:"Unable to set legacy inventory"});}});
  router.get("/categories",async(_req,res)=>{try{return res.json({categories:await all(db,"SELECT id,name,description,active,created_at FROM product_categories ORDER BY name COLLATE NOCASE")});}catch{return res.status(500).json({error:"Unable to list categories"});}});
  router.get("/featured",async(_req,res)=>{try{return res.json({products:await all(db,"SELECT f.product_id,f.sort_order,f.featured_at FROM featured_products f ORDER BY f.sort_order,f.featured_at,f.product_id")});}catch{return res.status(500).json({error:"Unable to load featured ordering"});}});
  router.post("/:id/featured",async(req,res)=>{
    const id=Number(req.params.id);
    if(!Number.isSafeInteger(id)||id<1||Object.keys(req.body||{}).length)return res.status(400).json({error:"Invalid product ID or request body"});
    try {
      const result=await transaction(db,async()=>{
        const eligible=await get(db,`SELECT p.id FROM products p LEFT JOIN users u ON u.id=p.owner_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id WHERE p.id=? AND ${PUBLIC_PRODUCT_PREDICATE}`,[id]);
        if(!eligible)return {unavailable:true};
        const current=await get(db,"SELECT sort_order FROM featured_products WHERE product_id=?",[id]);
        if(current)return {featured:true,added:false,sort_order:current.sort_order};
        const rows=await all(db,"SELECT sort_order FROM featured_products ORDER BY sort_order");
        if(rows.length>=12)return {full:true};
        const used=new Set(rows.map(row=>Number(row.sort_order)));
        let order=0;while(used.has(order))order+=1;
        await run(db,"INSERT INTO featured_products(product_id,featured_by,sort_order) VALUES(?,?,?)",[id,req.user.id,order]);
        await appendAdminAuditEvent(db, { actorUserId: req.user.id, action: "product.featured", entityType: "product", entityId: id, metadata: { sort_order: order } });
        return {featured:true,added:true,sort_order:order};
      });
      if(result.unavailable)return res.status(409).json({error:"Only currently public products can be featured"});
      if(result.full)return res.status(409).json({error:"The featured product limit of 12 has been reached"});
      return res.status(result.added?201:200).json(result);
    }catch{return res.status(500).json({error:"Unable to feature product"});}
  });
  router.delete("/:id/featured",async(req,res)=>{const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Invalid product ID"});try{await transaction(db,async()=>{const removed=await run(db,"DELETE FROM featured_products WHERE product_id=?",[id]);if(removed.changes)await appendAdminAuditEvent(db,{actorUserId:req.user.id,action:"product.unfeatured",entityType:"product",entityId:id,metadata:{}});});return res.json({featured:false});}catch{return res.status(500).json({error:"Unable to unfeature product"});}});
  router.get("/:id",async(req,res)=>{const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Invalid product ID"});try{const row=await get(db,`SELECT p.*,c.name AS category_name,im.storage_key AS primary_storage_key,im.source_type AS primary_image_source_type,im.rights_status AS primary_image_rights_status,im.rights_attribution_text AS primary_image_attribution_text,im.rights_attribution_url AS primary_image_attribution_url,im.rights_license_name AS primary_image_license_name,im.rights_license_url AS primary_image_license_url,pi.image_url AS primary_external_image_url,pi.provider AS primary_external_provider,pi.source_url AS primary_external_source_url,pi.creator AS primary_external_creator,pi.attribution_text AS primary_external_attribution_text,pi.attribution_url AS primary_external_attribution_url,pi.license_name AS primary_external_license_name,pi.license_url AS primary_external_license_url,u.name AS farmer_account_name,u.email AS farmer_email,a.farm_name AS farm_name FROM products p LEFT JOIN product_categories c ON c.id=p.category_id LEFT JOIN product_images im ON im.id=p.primary_image_id AND im.product_id=p.id LEFT JOIN provider_images pi ON pi.id=p.primary_external_image_id AND pi.product_id=p.id LEFT JOIN users u ON u.id=p.owner_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id WHERE p.id=?`,[id]);if(!row)return res.status(404).json({error:"Product not found"});const uploads=await all(db,"SELECT id,'upload' AS source_type,storage_key,mime_type,file_size,sort_order,rights_status,rights_attribution_text,rights_attribution_url,rights_license_name,rights_license_url FROM product_images WHERE product_id=? ORDER BY sort_order,id",[id]);const providers=await all(db,"SELECT id,'provider' AS source_type,image_url,provider,provider_asset_id,source_url,creator,attribution_text,attribution_url,license_name,license_url,sort_order FROM provider_images WHERE product_id=? ORDER BY sort_order,id",[id]);const images=[...uploads,...providers].sort((a,b)=>a.sort_order-b.sort_order||a.id-b.id);return res.json({product:{...makeProduct(row),approval_status:row.approval_status,moderation_reason:row.moderation_reason,harvest_date:row.harvest_date,archived_at:row.archived_at,created_at:row.created_at,updated_at:row.updated_at,content_version:productContentVersion(row,[...uploads.map(x=>({...x,source:"upload"})),...providers.map(x=>({...x,source:"provider"}))]),category_attribute_schema:await effectiveAttributeSchema(db,row.category_id),farmer:{id:row.owner_user_id,name:row.farm_name||row.farmer_account_name||null,email:row.owner_user_id?row.farmer_email:null},images}});}catch{return res.status(500).json({error:"Unable to load product"});}});
  return router;
}
module.exports={createAdminProductRouter};
