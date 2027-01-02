#ifndef MGU_TOUCH_H
#define MGU_TOUCH_H
/*
 * Touch routing (touch.c, from IterioDev's mgu-renderd): the centre display's touch PDUs (UDP 30567, the HMI's own input) are diverted here by one
 * nftables rule while an app has claimed screen areas (M_CLAIM). A gesture that starts in a visible app's claim
 * goes to that app (E_TOUCH) and the HMI never sees it; everything else is forwarded to the HMI unchanged.
 */

enum { ID8_CLIMATE_Y = 840 };

/* iface: where the display's PDUs arrive (the car: "vlan73", from saddr 160.48.199.115; "lo": a local sender);
 * saddr may be empty. area x,y,w,h (screen px) apps may claim, w 0 = all. Forks the guard: call
 * before the compositor connection. -1 = off. */
int touch_init(const char *iface, const char *saddr, const int area[4]);
void touch_auto_area(int w, int h, int area[4]); /* touch_area = auto on a w x h screen: iDrive 7 the whole
                                                   screen, iDrive 8 0,76,2880,764, any other size all (w 0) */
int touch_fd(void);                  /* the diverted PDUs (poll it), -1 when off */
void touch_read(void);               /* route what came in */
void touch_tick(int claimed);        /* every loop turn: claimed = a visible app has claims (2: an overlay) -> rule in or out;
                                        nft runs beside the loop, never blocking it */
int touch_busy(void);                /* nft is running: tick again soon */
int touch_guarded(void);             /* keep beating even with no clients while the rule may be in */
void touch_forget(int slot);         /* that app is gone: the rest of its gesture is dropped */
void touch_stop(void);               /* at exit: the guard takes the rule out */

/* provided by main.c */
int touch_owner_at(int x, int y, int in_area);      /* the client slot claiming screen pixel x, y, or -1; outside
                                                       the area only an overlay's claim counts */
void touch_send(int slot, int phase, int x, int y); /* E_TOUCH to it (phase 1 down, 2 move, 3 up; screen px): the
                                                       finger that began the gesture */
void touch_finger(int slot, int phase, int id, int x, int y); /* X_FINGER to it, if it asked (X_FINGERS): every
                                                       finger, id = the display's finger id (0..15); phase 4 (CANCEL)
                                                       a finger whose UP was lost, only while the app is shown */
void touch_outside(int x, int y);                   /* first finger down in a gesture owned by the HMI (screen px) */

#endif
