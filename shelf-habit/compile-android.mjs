// Compile the actual changed bridge against the installed Android API, with
// tiny caller stubs. This does not build an APK or prove WebView lifecycle.
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
const root = resolve('shelf-habit');
mkdirSync(join(root,'runtime'),{recursive:true});
const run=mkdtempSync(join(root,'runtime/android-compile-'));
const caller=join(run,'Callers.java');
writeFileSync(caller,`package app.yejian.reader;
class RustActivity extends android.app.Activity {
  boolean isClosedOrDestroyed(){return false;} boolean isOnHomeOrigin(){return true;}
  void showWebVerifyDialog(String a,String b,String c,WebVerifyDialog.Callback d){}
  void setStatusBarHidden(boolean a){} void setKeepAwake(boolean a){}
  void performHaptic(int a){} void setReaderActive(boolean a){}
}
class WebVerifyDialog {
  static boolean isAllowedHttpUrl(String a){return true;}
  interface Callback {void onComplete(String a,java.util.List<String> b,String c);void onCancel();}
}
class FileShareProvider {static android.net.Uri uriFor(java.io.File a){return null;}}
`);
const jar = process.env.ANDROID_JAR || join(process.env.LOCALAPPDATA,'Android/Sdk/platforms/android-37.2/android.jar');
execFileSync('javac',['-encoding','UTF-8','-cp',jar,'-d',join(run,'classes'),caller,
  join(root,'candidate/rust-reader/platform/android/app/src/main/java/app/yejian/reader/NativeUiBridge.java')],{stdio:'inherit'});
console.log('Android bridge compilation: actual bridge + caller stubs + installed android.jar');
