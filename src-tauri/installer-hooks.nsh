!macro NSIS_HOOK_PREINSTALL
  !if "${PRODUCTNAME}" == "LibManor"
    ${If} $UpdateMode <> 1
    ${AndIfNot} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
      System::Store "s"
      ; A zero-capacity probe returns ERROR_INSUFFICIENT_BUFFER (122) for any match.
      ; NSIS can leave the output count empty for zero matches. Check the return code.
      StrCpy $2 "error"
      System::Call 'kernel32::FindPackagesByPackageFamily(w "KeisXR.LibManor_wynnhfzktajyy", i 16, *i 0 .r0, p 0, *i 0 .r1, p 0, p 0) i .r2'
      ${If} $2 != 0
        ${If} $2 == 122
          MessageBox MB_ICONSTOP|MB_OK "Microsoft Store 版の LibManor がインストールされています。必要なデータを ZIP に保存し、Store 版をアンインストールしてからやり直してください。" /SD IDOK
        ${Else}
          MessageBox MB_ICONSTOP|MB_OK "Microsoft Store 版の登録を確認できません。Windows の設定で確認してください。" /SD IDOK
        ${EndIf}
        System::Store "l"
        Abort
      ${EndIf}
      System::Store "l"
    ${EndIf}
  !endif
!macroend
