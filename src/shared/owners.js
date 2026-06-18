const owners = new Set();
if (process.env.OWNER_ID) {
  process.env.OWNER_ID.split(',').forEach(id => owners.add(id.trim()));
}
function isOwner(userId) { return owners.has(userId); }
function addOwner(userId) { owners.add(userId); }
function removeOwner(userId) { owners.delete(userId); }
module.exports = { isOwner, addOwner, removeOwner };
