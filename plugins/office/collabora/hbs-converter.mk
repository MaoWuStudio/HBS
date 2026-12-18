# Additional local target for the HBS headless runtime, used with the generated Makefile.
.PHONY: hbs-converter
hbs-converter: $(ONLINE_BUILD)/config.status
	"$(MSBUILD)" -nologo -nr:false -v:minimal -p:Configuration=$(CONFIG) -p:Platform=$(PLATFORM) -p:SolutionDir='$(SOLUTION_DIR)\' '$(SRC_ROOT)/windows/coda/COConvert/COConvert.vcxproj'
	test -s '$(ONLINE_BUILD)/windows/coda/$(PLATFORM)/$(CONFIG)/program/COConvert.exe'
