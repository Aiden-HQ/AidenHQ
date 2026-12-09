import fs from "node:fs";
for (const f of fs.readdirSync(".").filter(x=>/\.test\.tsx?$/.test(x))) {
  const L = fs.readFileSync(f,"utf8").split("\n"); let ch=false;
  for (let i=L.length-1;i>=0;i--) {
    if (!/^describe\(/.test(L[i])) continue;
    let j=i+1; while (j<L.length && L[j] !== "});") j++;
    if (!L.slice(i,j).some(l=>/^\s*(it|test)\(/.test(l))) { L.splice(i, j-i+1 + (L[j+1]==="" ?1:0)); ch=true; console.log("rm describe",f,i+1); }
  }
  if (ch) fs.writeFileSync(f,L.join("\n"));
}
